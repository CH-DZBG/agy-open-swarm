'use strict';

const crypto = require('node:crypto');
const store = require('./store.cjs');
const config = require('./config.cjs');
const sandbox = require('./tools_sandbox.cjs');

function buildSystemPrompt({ allowShell = false, readOnly = false, language = config.DEFAULT_LANGUAGE, extraSystemPrompt = '' } = {}) {
  const shellRule = allowShell
    ? '- Shell tool (`run_shell`) is enabled; you may run focused tests or build checks when helpful.'
    : '- Shell execution is disabled; focus purely on reading, writing, and editing files cleanly, and include suggested verification commands at the end.';
  const writeRule = readOnly
    ? '- You are in READ-ONLY verifier/reviewer mode; never attempt to edit files directly—report exact issues and line numbers.'
    : '- Modify or create only the files explicitly requested in the task; never touch unrelated files.';

  let langRule = '- Language requirement: Conduct all internal reasoning/thinking and final summaries strictly in Simplified Chinese (简体中文). Keep code identifiers, file paths, and commands exact.';
  if (language === 'en') {
    langRule = '- Language requirement: Conduct all internal reasoning/thinking and final summaries in English.';
  } else if (language === 'auto') {
    langRule = '- Language requirement: Match the language of the user task in both reasoning and final summaries.';
  }

  const parts = [
    'You are an autonomous coding agent working inside a local workspace.',
    'Rules:',
    '- Always inspect existing files (`list_files`, `read_file`, `grep_search`) before making changes or judgments.',
    writeRule,
    '- Write clean, idiomatic, well-tested code matching the project conventions.',
    shellRule,
    langRule,
    '- When finished, summarize the exact files modified/created (or verified) and key outcomes.'
  ];
  if (extraSystemPrompt && String(extraSystemPrompt).trim()) {
    parts.push('', String(extraSystemPrompt).trim());
  }
  return parts.join('\n');
}

function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(oc_sk_|sk-)[A-Za-z0-9_-]{8,}/g, '$1<REDACTED>')
    .replace(/\b(AIza[0-9A-Za-z_-]{10})[0-9A-Za-z_-]+/g, '$1<REDACTED>')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{6})[A-Za-z0-9]+/g, '$1<REDACTED>')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1<REDACTED>')
    .replace(/((?:API_KEY|SECRET|TOKEN|PASSWORD)\s*[:=]\s*['"]?)[^\s'"\r\n]{6,}/gi, '$1<REDACTED>');
}

function trimSessionMessages(messages, maxToolChars = 4000, keepTail = 24, maxTotalChars = 140000) {
  if (!Array.isArray(messages) || messages.length <= keepTail + 2) return messages;
  let total = 0;
  for (const m of messages) {
    if (m && typeof m.content === 'string') total += m.content.length;
  }
  if (total <= maxTotalChars) return messages;

  const keepRecentFrom = messages.length - keepTail;
  return messages.map((m, idx) => {
    if (idx <= 1 || idx >= keepRecentFrom) return m;
    if (m && m.role === 'tool' && typeof m.content === 'string' && m.content.length > maxToolChars) {
      return { ...m, content: m.content.slice(0, maxToolChars) + '\n... (trimmed old tool output)' };
    }
    return m;
  });
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runDirectAgent(opts = {}) {
  const {
    taskId,
    taskText,
    execCwd,
    dataDir,
    baseUrl,
    apiKey = '',
    providerId = '',
    model = config.PROVIDER_PRESETS[0].defaultModel,
    reasoningEffort = config.DEFAULT_EFFORT,
    language = config.DEFAULT_LANGUAGE,
    allowShell = false,
    readOnly = false,
    extraSystemPrompt = '',
    extraToolDefs = [],
    extraToolHandler = null,
    persistTaskRecord = true,
    sessionId: inputSessionId,
    maxSteps: inputMaxSteps = config.DEFAULT_MAX_STEPS,
    timeoutSec = 300,
    retryBaseDelayMs = 800,
    abortController = new AbortController(),
    fetchImpl = globalThis.fetch,
    onEvent = null
  } = opts;

  const sessionId = inputSessionId ? String(inputSessionId).trim() : `sess-${crypto.randomUUID()}`;
  const maxSteps = Math.min(60, Math.max(1, Number(inputMaxSteps) || config.DEFAULT_MAX_STEPS));
  const deadline = Date.now() + Math.min(900, Math.max(15, Number(timeoutSec) || 300)) * 1000;

  const emitLog = (ev) => {
    if (taskId) {
      try { store.appendLog(dataDir, taskId, ev); } catch {}
    }
    if (typeof onEvent === 'function') {
      try { onEvent(ev); } catch {}
    }
  };

  if (persistTaskRecord && taskId) {
    store.upsertTask(dataDir, { taskId, sessionId });
  }
  emitLog({ type: 'session', sessionId, cwd: execCwd, providerId, model });

  let messages;
  const freshSystemMsg = { role: 'system', content: buildSystemPrompt({ allowShell, readOnly, language, extraSystemPrompt }) };
  const existingSession = inputSessionId ? store.loadSession(dataDir, sessionId) : null;
  if (existingSession && Array.isArray(existingSession.messages) && existingSession.messages.length > 0) {
    const rest = existingSession.messages[0]?.role === 'system'
      ? existingSession.messages.slice(1)
      : existingSession.messages.slice();
    messages = [freshSystemMsg, ...rest, { role: 'user', content: taskText }];
  } else {
    messages = [
      freshSystemMsg,
      { role: 'user', content: taskText }
    ];
  }

  const toolCalls = [];
  const usageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
  const textChunks = [];
  let finalText = '';
  let status = 'completed';
  let exitCode = 0;
  let error = '';
  let effortUnsupported = false;

  const chatUrl = config.resolveChatUrl(baseUrl);
  const tools = sandbox.getToolDefinitions({ allowShell, readOnly, extraTools: extraToolDefs });
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': config.USER_AGENT
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (config.isOpenCodeGoUrl(baseUrl)) {
    headers['x-opencode-session'] = `agy-open-swarm-${sessionId}`;
  }

  for (let step = 1; step <= maxSteps; step++) {
    if (abortController.signal.aborted || (taskId && store.hasCancelFlag(dataDir, taskId))) {
      if (!abortController.signal.aborted) {
        try { abortController.abort(); } catch {}
      }
      status = 'cancelled';
      exitCode = 1;
      error = '已被用户或主代理取消';
      break;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      status = 'failed';
      exitCode = 1;
      error = `执行超时（>${timeoutSec}s）`;
      break;
    }

    emitLog({ type: 'status', phase: 'step_start', step });

    const liveMessages = trimSessionMessages(messages, 4000, 24, 140000);
    const reqBody = {
      model,
      stream: false,
      messages: liveMessages,
      tools,
      tool_choice: 'auto'
    };
    if (!effortUnsupported && reasoningEffort && reasoningEffort !== 'low') {
      reqBody.reasoning_effort = reasoningEffort;
    }

    const perStepTimeoutMs = Math.min(75000, Math.max(15000, Number(opts.stepTimeoutMs) || 75000));
    const doFetch = async (bodyObj) => {
      const reqController = new AbortController();
      const onParentAbort = () => reqController.abort();
      abortController.signal.addEventListener('abort', onParentAbort, { once: true });
      const stepWaitMs = Math.max(100, Math.min(perStepTimeoutMs, deadline - Date.now()));
      const stepTimer = setTimeout(() => reqController.abort(), stepWaitMs);
      try {
        return await fetchImpl(chatUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyObj),
          signal: reqController.signal
        });
      } finally {
        clearTimeout(stepTimer);
        abortController.signal.removeEventListener('abort', onParentAbort);
      }
    };

    const isRetryableStatus = (code) => code === 429 || code === 502 || code === 503 || code === 504;
    const baseDelay = Math.max(0, Number(retryBaseDelayMs) || 0);
    const maxRetries = 3;

    const doFetchWithRetry = async (bodyObj) => {
      let lastRes = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (abortController.signal.aborted || (taskId && store.hasCancelFlag(dataDir, taskId))) {
          throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
        }
        try {
          lastRes = await doFetch(bodyObj);
          if (lastRes.ok || !isRetryableStatus(lastRes.status) || attempt === maxRetries) {
            return lastRes;
          }
          const delayMs = Math.min(deadline - Date.now() - 100, baseDelay * (2 ** attempt));
          if (delayMs <= 0) return lastRes;
          emitLog({
            type: 'status',
            phase: 'step_retry',
            step,
            attempt: attempt + 1,
            httpStatus: lastRes.status,
            delayMs
          });
          await sleepAbortable(delayMs, abortController.signal);
        } catch (err) {
          if (abortController.signal.aborted || (taskId && store.hasCancelFlag(dataDir, taskId)) || Date.now() >= deadline || attempt === maxRetries) {
            throw err;
          }
          const delayMs = Math.min(deadline - Date.now() - 100, baseDelay * (2 ** attempt));
          if (delayMs <= 0) throw err;
          emitLog({
            type: 'status',
            phase: 'step_retry',
            step,
            attempt: attempt + 1,
            error: String(err?.message || err).slice(0, 140),
            delayMs
          });
          await sleepAbortable(delayMs, abortController.signal);
        }
      }
      return lastRes;
    };

    let res;
    try {
      res = await doFetchWithRetry(reqBody);
    } catch (err) {
      if (abortController.signal.aborted || (taskId && store.hasCancelFlag(dataDir, taskId))) {
        status = 'cancelled';
        exitCode = 1;
        error = '已被用户或主代理取消';
      } else if (Date.now() >= deadline) {
        status = 'failed';
        exitCode = 1;
        error = `执行超时（>${timeoutSec}s）`;
      } else {
        status = 'failed';
        exitCode = 1;
        error = `API 请求失败：${err?.message || err}`;
      }
      emitLog({ type: 'runner_error', error });
      break;
    }

    if (!res.ok) {
      let detail = '';
      try {
        const raw = await res.text();
        try {
          const j = JSON.parse(raw);
          detail = j?.error?.message || j?.message || raw;
        } catch {
          detail = raw;
        }
      } catch {}

      if (res.status === 400 && !effortUnsupported && reqBody.reasoning_effort && /reasoning/i.test(String(detail))) {
        effortUnsupported = true;
        delete reqBody.reasoning_effort;
        emitLog({ type: 'status', phase: 'effort_fallback', detail: String(detail).slice(0, 200) });
        try {
          res = await doFetchWithRetry(reqBody);
        } catch (err) {
          status = abortController.signal.aborted ? 'cancelled' : 'failed';
          exitCode = 1;
          error = abortController.signal.aborted ? '已被用户或主代理取消' : `API 请求失败：${err?.message || err}`;
          emitLog({ type: 'runner_error', error });
          break;
        }
        if (!res.ok) {
          detail = '';
          try { detail = await res.text(); } catch {}
        }
      }

      if (!res.ok) {
        status = 'failed';
        exitCode = 1;
        error = `API 返回 ${res.status}${detail ? `：${redactSecrets(String(detail)).slice(0, 300)}` : ''}`;
        emitLog({ type: 'runner_error', error });
        break;
      }
    }

    let json;
    try {
      json = await res.json();
    } catch (err) {
      status = 'failed';
      exitCode = 1;
      error = `解析模型响应 JSON 失败：${err?.message || err}`;
      emitLog({ type: 'runner_error', error });
      break;
    }

    if (json?.usage) {
      const inTok = Number(json.usage.prompt_tokens ?? json.usage.input_tokens ?? 0) || 0;
      const outTok = Number(json.usage.completion_tokens ?? json.usage.output_tokens ?? 0) || 0;
      const cacheTok = Number(
        json.usage.prompt_tokens_details?.cached_tokens ??
        json.usage.input_tokens_details?.cached_tokens ??
        json.usage.prompt_cache_hit_tokens ??
        0
      ) || 0;
      const totTok = Number(json.usage.total_tokens) || (inTok + outTok);
      usageTotals.inputTokens += inTok;
      usageTotals.outputTokens += outTok;
      usageTotals.cacheReadTokens += cacheTok;
      usageTotals.totalTokens += totTok;
      if (persistTaskRecord && taskId) {
        store.upsertTask(dataDir, { taskId, usage: { ...usageTotals } });
      }
      emitLog({
        type: 'status',
        phase: 'step_end',
        step,
        usage: { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cacheTok, totalTokens: totTok }
      });
    }

    const msg = json?.choices?.[0]?.message;
    if (!msg || typeof msg !== 'object') {
      status = 'failed';
      exitCode = 1;
      error = '模型返回空消息（choices[0].message 缺失）';
      emitLog({ type: 'runner_error', error });
      break;
    }

    const reasoning = msg.reasoning_content ?? msg.reasoning ?? '';
    if (typeof reasoning === 'string' && reasoning.trim()) {
      emitLog({ type: 'thinking', text: reasoning.slice(0, 1200) });
    }
    if (typeof msg.content === 'string' && msg.content.trim()) {
      textChunks.push(msg.content);
      emitLog({ type: 'text', text: msg.content.slice(0, 1200) });
    }

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length > 0) {
      const assistantMsg = {
        role: 'assistant',
        content: msg.content ?? '',
        tool_calls: calls
      };
      if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
        assistantMsg.reasoning_content = msg.reasoning_content;
      }
      messages.push(assistantMsg);

      for (let i = 0; i < calls.length; i++) {
        const tc = calls[i];
        const callId = tc.id || `call_${step}_${i}`;
        if (abortController.signal.aborted || (taskId && store.hasCancelFlag(dataDir, taskId))) {
          if (!abortController.signal.aborted) {
            try { abortController.abort(); } catch {}
          }
          // Fill cancelled tool results for remaining tool_calls so saved session never contains orphan tool_calls
          for (let j = i; j < calls.length; j++) {
            const remId = calls[j]?.id || `call_${step}_${j}`;
            messages.push({ role: 'tool', tool_call_id: remId, content: 'Error: 任务已取消，未执行该工具调用' });
          }
          break;
        }
        const toolName = tc.function?.name || '';
        let parsedArgs = {};
        let parseErr = '';
        const rawArgs = tc.function?.arguments;
        if (typeof rawArgs === 'string' && rawArgs.trim()) {
          try {
            parsedArgs = JSON.parse(rawArgs);
          } catch (err) {
            parseErr = `Error: 工具参数 JSON 解析失败 (${err.message})`;
          }
        } else if (rawArgs && typeof rawArgs === 'object') {
          parsedArgs = rawArgs;
        }

        const item = {
          callId,
          tool: toolName,
          target: sandbox.summarizeToolTarget(toolName, parsedArgs),
          status: 'running'
        };
        toolCalls.push(item);
        if (persistTaskRecord && taskId) {
          store.upsertTask(dataDir, { taskId, toolCount: toolCalls.length });
        }
        emitLog({ type: 'tool_call', callId, tool: toolName, target: item.target });

        const resultStr = parseErr || await sandbox.executeTool(toolName, parsedArgs, {
          cwd: execCwd,
          allowShell,
          readOnly,
          signal: abortController.signal,
          extraToolHandler
        });

        item.status = String(resultStr).startsWith('Error:') ? 'failed' : 'completed';
        emitLog({
          type: 'tool_result',
          callId,
          status: item.status,
          preview: redactSecrets(String(resultStr)).slice(0, 400)
        });

        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: String(resultStr)
        });
      }

      if (abortController.signal.aborted || (taskId && store.hasCancelFlag(dataDir, taskId))) {
        status = 'cancelled';
        exitCode = 1;
        error = '已被用户或主代理取消';
        break;
      }

      if (step === maxSteps) {
        status = 'failed';
        exitCode = 1;
        error = `超过最大推理步数限制 (${maxSteps})`;
        emitLog({ type: 'runner_error', error });
      }
      continue;
    }

    finalText = String(msg.content || '').trim() || textChunks.join('\n').trim();
    messages.push({ role: 'assistant', content: finalText });
    emitLog({ type: 'final', text: finalText });
    status = 'completed';
    exitCode = 0;
    break;
  }

  try {
    store.saveSession(dataDir, sessionId, {
      sessionId,
      providerId,
      model,
      baseUrl,
      cwd: execCwd,
      updatedAt: new Date().toISOString(),
      messages: trimSessionMessages(messages)
    });
  } catch {}

  return {
    status,
    exitCode,
    sessionId,
    finalText: finalText || textChunks.join('\n').trim(),
    toolCalls,
    usage: usageTotals,
    error
  };
}

module.exports = {
  buildSystemPrompt,
  redactSecrets,
  trimSessionMessages,
  runDirectAgent
};
