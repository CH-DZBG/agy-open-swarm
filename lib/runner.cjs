'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const store = require('./store.cjs');
const config = require('./config.cjs');
const directRunner = require('./direct_runner.cjs');
const worktree = require('./worktree.cjs');

const DEFAULT_TIMEOUT_SEC = 300;
const MAX_TIMEOUT_SEC = 900;

const activeTasks = new Map(); // taskId -> { abortController, cancelled, dataDir, promise }
const activeRunning = new Set();
const pendingQueue = []; // { taskId, dataDir, limitOverride, runNow, cancelQueued, promise }
let queuePollTimer = null;

function checkCrossProcessCancels(defaultDataDir) {
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    const item = pendingQueue[i];
    const dir = item.dataDir || defaultDataDir;
    if (store.hasCancelFlag(dir, item.taskId)) {
      pendingQueue.splice(i, 1);
      item.cancelQueued();
      store.clearCancelFlag(dir, item.taskId);
    }
  }
  for (const [tid, entry] of activeTasks.entries()) {
    const dir = entry.dataDir || defaultDataDir;
    if (!entry.cancelled && store.hasCancelFlag(dir, tid)) {
      entry.cancelled = true;
      try { entry.abortController?.abort(); } catch {}
    }
  }
}

function ensureQueueTimer(defaultDataDir) {
  const needsTimer = pendingQueue.length > 0 || activeTasks.size > 0;
  if (needsTimer && !queuePollTimer) {
    queuePollTimer = setInterval(() => {
      pumpQueue(defaultDataDir);
    }, 500);
    if (typeof queuePollTimer.unref === 'function') queuePollTimer.unref();
  } else if (!needsTimer && queuePollTimer) {
    clearInterval(queuePollTimer);
    queuePollTimer = null;
  }
}

function pumpQueue(defaultDataDir) {
  try {
    checkCrossProcessCancels(defaultDataDir);
    while (pendingQueue.length > 0) {
      const head = pendingQueue[0];
      const limit = head.limitOverride !== undefined
        ? head.limitOverride
        : config.loadConfig(head.dataDir || defaultDataDir).maxConcurrency;
      if (limit > 0 && activeRunning.size >= limit) {
        break;
      }
      pendingQueue.shift();
      activeRunning.add(head.taskId);
      try {
        head.runNow();
      } catch (err) {
        activeRunning.delete(head.taskId);
        if (typeof head.failQueued === 'function') head.failQueued(err);
      }
    }
    ensureQueueTimer(defaultDataDir);
  } catch {}
}

function startTask(opts = {}) {
  const taskText = String(opts.task || '').trim();
  if (!taskText) {
    throw new Error('task 不能为空');
  }
  const cwd = path.resolve(String(opts.cwd || process.cwd()));
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`工作目录不存在: ${cwd}`);
  }

  const dataDir = store.resolveDataDir(opts.dataDir);
  const cfg = config.loadConfig(dataDir);
  const taskId = `wrk-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const sessionId = opts.sessionId ? String(opts.sessionId).trim() : '';
  const priorTask = sessionId ? store.findTaskBySessionId(dataDir, sessionId) : null;
  const parentTaskId = priorTask ? priorTask.taskId : '';

  const providerId = String(opts.providerId || opts.provider || priorTask?.providerId || cfg.defaultProviderId || '').trim();
  const auth = config.resolveProviderAuth(dataDir, {
    providerId,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model || priorTask?.model
  });
  if (!auth.apiKey && !auth.isLocal) {
    throw new Error(
      `Provider "${auth.providerName}" 未配置 API Key：请在看板「模型库 Providers」中填入 API Key，或配置环境变量 AGY_OPEN_SWARM_API_KEY / OPENAI_API_KEY / OPENCODE_GO_API_KEY。`
    );
  }

  const model = String(opts.model || auth.model || cfg.defaultModel).trim();
  const family = config.detectModelFamily(model, auth.providerId);
  const rawEffort = cfg.lockReasoningEffort
    ? cfg.reasoningEffort
    : String(opts.reasoningEffort || cfg.reasoningEffort || config.DEFAULT_EFFORT).trim();
  const reasoningEffort = config.VALID_EFFORTS.includes(rawEffort) ? rawEffort : config.DEFAULT_EFFORT;
  const language = config.VALID_LANGUAGES.includes(opts.language)
    ? opts.language
    : (cfg.language || config.DEFAULT_LANGUAGE);
  const allowShell = Boolean(opts.allowShell);
  const maxSteps = Math.min(60, Math.max(1, Number(opts.maxSteps) || cfg.maxSteps || config.DEFAULT_MAX_STEPS));
  const timeoutSec = Math.min(MAX_TIMEOUT_SEC, Math.max(15, Number(opts.timeoutSec) || DEFAULT_TIMEOUT_SEC));

  let worktreeInfo = null;
  let execCwd = cwd;
  let gitCwd = cwd;

  if (opts.worktree === true) {
    worktreeInfo = worktree.createWorktree(cwd, dataDir, taskId, 'osw-wt');
    execCwd = worktreeInfo.execCwd;
    gitCwd = worktreeInfo.worktreePath;
  } else if (sessionId && opts.worktree === undefined) {
    const wt = priorTask && priorTask.worktree;
    if (
      wt &&
      wt.enabled &&
      !wt.cleaned &&
      wt.execCwd &&
      fs.existsSync(wt.execCwd) &&
      (worktree.sameDir(cwd, priorTask.cwd) || worktree.sameDir(cwd, wt.repoRoot))
    ) {
      worktreeInfo = { ...wt };
      execCwd = wt.execCwd;
      gitCwd = wt.worktreePath || wt.execCwd;
    }
  }

  const hasLimitOverride =
    opts.maxConcurrency !== undefined &&
    opts.maxConcurrency !== null &&
    opts.maxConcurrency !== '' &&
    Number.isFinite(Number(opts.maxConcurrency));
  const limitOverride = hasLimitOverride
    ? Math.min(16, Math.max(0, Math.round(Number(opts.maxConcurrency))))
    : undefined;
  const effectiveLimit = limitOverride !== undefined ? limitOverride : cfg.maxConcurrency;
  const shouldQueue = effectiveLimit > 0 && activeRunning.size >= effectiveLimit;
  const queuePosition = shouldQueue ? pendingQueue.length + 1 : 0;

  const createdAt = new Date().toISOString();
  store.upsertTask(dataDir, {
    taskId,
    parentTaskId,
    status: shouldQueue ? 'queued' : 'running',
    cwd,
    worktree: worktreeInfo,
    providerId: auth.providerId,
    providerName: auth.providerName,
    model,
    family,
    reasoningEffort,
    language,
    allowShell,
    promptPreview: taskText.slice(0, 140),
    sessionId: sessionId || '',
    pid: process.pid,
    createdAt,
    startedAt: shouldQueue ? '' : createdAt,
    finishedAt: '',
    durationMs: 0,
    exitCode: null,
    changedFiles: [],
    diffStat: '',
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
    toolCount: 0,
    finalPreview: '',
    error: ''
  });

  if (shouldQueue) {
    store.appendLog(dataDir, taskId, {
      type: 'runner_queued',
      queuePosition,
      maxConcurrency: effectiveLimit,
      cwd: execCwd,
      worktreePath: worktreeInfo ? worktreeInfo.worktreePath : null,
      branch: worktreeInfo ? worktreeInfo.branch : null,
      providerId: auth.providerId,
      model
    });
  }

  const executeBody = () => {
    store.appendLog(dataDir, taskId, {
      type: 'runner_start',
      parentTaskId: parentTaskId || null,
      cwd: execCwd,
      worktreePath: worktreeInfo ? worktreeInfo.worktreePath : null,
      branch: worktreeInfo ? worktreeInfo.branch : null,
      providerId: auth.providerId,
      model,
      allowShell,
      resumedSessionId: sessionId || null
    });

    const abortController = new AbortController();
    const entry = {
      abortController,
      cancelled: false,
      dataDir,
      promise: null
    };

    const runPromise = (async () => {
      const t0 = Date.now();
      let beforeSnap = { isGitRepo: false, files: new Map() };
      let directRes;
      try {
        beforeSnap = await worktree.captureGitSnapshot(gitCwd);
        directRes = await directRunner.runDirectAgent({
          taskId,
          taskText,
          execCwd,
          dataDir,
          baseUrl: auth.baseUrl,
          apiKey: auth.apiKey,
          providerId: auth.providerId,
          model,
          reasoningEffort,
          language,
          allowShell,
          sessionId: sessionId || undefined,
          maxSteps,
          timeoutSec,
          retryBaseDelayMs: opts.retryBaseDelayMs,
          abortController,
          fetchImpl: opts.fetchImpl
        });
      } catch (err) {
        directRes = {
          status: entry.cancelled ? 'cancelled' : 'failed',
          exitCode: 1,
          sessionId: sessionId || '',
          finalText: '',
          toolCalls: [],
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
          error: err?.message || String(err)
        };
      } finally {
        activeTasks.delete(taskId);
        activeRunning.delete(taskId);
        store.clearCancelFlag(dataDir, taskId);
      }

      const durationMs = Date.now() - t0;
      const delta = await worktree.computeGitDelta(gitCwd, beforeSnap);
      const finalStatus = entry.cancelled ? 'cancelled' : directRes.status;
      const finalErr = entry.cancelled ? '已被用户或主代理取消' : (directRes.error || '');

      const rec = store.upsertTask(dataDir, {
        taskId,
        status: finalStatus,
        sessionId: directRes.sessionId || sessionId || '',
        finishedAt: new Date().toISOString(),
        durationMs,
        exitCode: directRes.exitCode,
        changedFiles: delta.changedFiles,
        diffStat: delta.diffStat,
        usage: directRes.usage,
        toolCount: directRes.toolCalls.length,
        finalPreview: String(directRes.finalText || '').slice(0, 600),
        error: finalErr
      });

      store.appendLog(dataDir, taskId, {
        type: 'runner_end',
        status: finalStatus,
        exitCode: directRes.exitCode,
        durationMs,
        changedFiles: delta.changedFiles
      });

      pumpQueue(dataDir);
      return {
        ...rec,
        toolCalls: directRes.toolCalls,
        finalText: directRes.finalText
      };
    })();

    entry.promise = runPromise;
    activeTasks.set(taskId, entry);
    ensureQueueTimer(dataDir);
    return runPromise;
  };

  if (shouldQueue) {
    let resolveQueued;
    let rejectQueued;
    const queuedPromise = new Promise((res, rej) => {
      resolveQueued = res;
      rejectQueued = rej;
    });
    pendingQueue.push({
      taskId,
      dataDir,
      limitOverride,
      promise: queuedPromise,
      runNow: () => {
        store.upsertTask(dataDir, { taskId, status: 'running', startedAt: new Date().toISOString() });
        store.appendLog(dataDir, taskId, { type: 'runner_dequeued' });
        executeBody().then(resolveQueued, rejectQueued);
      },
      cancelQueued: () => {
        const rec = store.upsertTask(dataDir, {
          taskId,
          status: 'cancelled',
          finishedAt: new Date().toISOString(),
          error: '在队列中已取消'
        });
        store.appendLog(dataDir, taskId, { type: 'runner_cancelled' });
        resolveQueued({ ...rec, toolCalls: [], finalText: '' });
      },
      failQueued: (err) => {
        try {
          const rec = store.upsertTask(dataDir, {
            taskId,
            status: 'failed',
            finishedAt: new Date().toISOString(),
            error: err?.message || '启动任务失败'
          });
          resolveQueued({ ...rec, toolCalls: [], finalText: '' });
        } catch {
          rejectQueued(err);
        }
      }
    });
    ensureQueueTimer(dataDir);
    return {
      taskId,
      providerId: auth.providerId,
      model,
      family,
      status: 'queued',
      queuePosition,
      parentTaskId,
      worktree: worktreeInfo,
      promise: queuedPromise
    };
  }

  activeRunning.add(taskId);
  const promise = executeBody();
  return {
    taskId,
    providerId: auth.providerId,
    model,
    family,
    status: 'running',
    queuePosition: 0,
    parentTaskId,
    worktree: worktreeInfo,
    promise
  };
}

async function runTask(opts) {
  const { promise } = startTask(opts);
  return promise;
}

function summarizeTaskCompact(t) {
  if (!t) return null;
  return {
    taskId: t.taskId,
    status: t.status,
    providerId: t.providerId,
    model: t.model,
    family: t.family,
    sessionId: t.sessionId,
    durationMs: t.durationMs,
    exitCode: t.exitCode,
    changedFiles: t.changedFiles,
    diffStat: t.diffStat,
    worktree: t.worktree,
    usage: t.usage,
    finalPreview: t.finalPreview,
    error: t.error
  };
}

async function waitTasks(dataDir, { taskIds, mode = 'all', timeoutSec = 60 } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (ids.length === 0) {
    throw new Error('taskIds 不能为空数组');
  }
  const waitMode = mode === 'any' ? 'any' : 'all';
  const timeoutMs = Math.min(120, Math.max(1, Number(timeoutSec) || 60)) * 1000;
  const deadline = Date.now() + timeoutMs;

  const inspect = () => {
    const done = [];
    const pending = [];
    const missing = [];
    for (const id of ids) {
      const t = store.getTask(resolvedDir, id, { reconcile: true });
      if (!t) missing.push(id);
      else if (t.status && t.status !== 'running' && t.status !== 'queued') done.push(summarizeTaskCompact(t));
      else pending.push(id);
    }
    return { done, pending, missing };
  };

  let snap = inspect();
  const isSatisfied = (s) => (waitMode === 'any' ? s.done.length > 0 || s.pending.length === 0 : s.pending.length === 0);

  let timedOut = false;
  while (!isSatisfied(snap)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      break;
    }
    const waiters = snap.pending
      .map((id) => activeTasks.get(id)?.promise || pendingQueue.find((q) => q.taskId === id)?.promise)
      .filter(Boolean);

    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(tHandle);
        resolve();
      };
      const tickMs = waiters.length > 0 ? remaining : Math.min(remaining, 500);
      const tHandle = setTimeout(finish, tickMs);
      for (const p of waiters) {
        Promise.resolve(p).then(finish, finish);
      }
    });

    snap = inspect();
  }

  return { timedOut, mode: waitMode, done: snap.done, pending: snap.pending, missing: snap.missing };
}

function cancelTask(dataDir, taskId) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const task = store.getTask(resolvedDir, taskId, { reconcile: true });
  if (!task) return { ok: false, error: `未找到任务 ${taskId}` };
  if (task.status !== 'running' && task.status !== 'queued') {
    return { ok: false, error: `任务当前状态为 ${task.status}，已结束无需取消`, task };
  }

  store.setCancelFlag(resolvedDir, taskId);

  const qIdx = pendingQueue.findIndex((q) => q.taskId === taskId);
  if (qIdx >= 0) {
    const [item] = pendingQueue.splice(qIdx, 1);
    item.cancelQueued();
    store.clearCancelFlag(resolvedDir, taskId);
    pumpQueue(resolvedDir);
    return { ok: true, task: store.getTask(resolvedDir, taskId) };
  }

  const active = activeTasks.get(taskId);
  if (active) {
    active.cancelled = true;
    try { active.abortController?.abort(); } catch {}
  }

  const updated = store.upsertTask(resolvedDir, {
    taskId,
    status: 'cancelled',
    finishedAt: new Date().toISOString(),
    error: '已手动停止'
  });
  store.appendLog(resolvedDir, taskId, { type: 'runner_cancelled' });
  return { ok: true, task: updated };
}

function diffWorktree(dataDir, taskId) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const task = store.getTask(resolvedDir, taskId, { reconcile: true });
  if (!task) return { ok: false, error: `未找到任务 ${taskId}` };
  const res = worktree.diffWorktreeInfo(task.worktree);
  return res.ok ? { ...res, taskId } : res;
}

function applyWorktree(dataDir, taskId, { cleanup = false, commitMessage } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const task = store.getTask(resolvedDir, taskId, { reconcile: true });
  if (!task) return { ok: false, error: `未找到任务 ${taskId}` };
  if ((task.status === 'running' || task.status === 'queued') && (activeTasks.has(taskId) || activeRunning.has(taskId) || pendingQueue.some((q) => q.taskId === taskId))) {
    return { ok: false, error: '任务仍在运行或排队中，请等待完成或停止后再合并' };
  }
  const res = worktree.applyWorktreeInfo(task.worktree, {
    cleanup: false,
    commitMessage: commitMessage || `chore(agy-open-swarm): apply ${taskId}`
  });
  if (!res.ok) return res;
  let cleanupResult = null;
  if (cleanup) {
    cleanupResult = cleanupWorktree(resolvedDir, taskId, { deleteBranch: true });
  }
  return { ...res, taskId, cleaned: Boolean(cleanupResult?.ok), cleanup: cleanupResult };
}

function cleanupWorktree(dataDir, taskId, { deleteBranch = true } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const task = store.getTask(resolvedDir, taskId, { reconcile: true });
  if (!task) return { ok: false, error: `未找到任务 ${taskId}` };
  if ((task.status === 'running' || task.status === 'queued') && (activeTasks.has(taskId) || activeRunning.has(taskId) || pendingQueue.some((q) => q.taskId === taskId))) {
    return { ok: false, error: '任务仍在运行或排队中，请先停止任务再清理 worktree' };
  }
  const res = worktree.cleanupWorktreeInfo(task.worktree, { deleteBranch });
  if (res.ok && task.worktree?.worktreePath) {
    store.markWorktreeCleanedForPath(resolvedDir, task.worktree.worktreePath, new Date().toISOString());
    store.appendLog(resolvedDir, taskId, {
      type: 'runner_worktree_cleaned',
      worktreePath: task.worktree.worktreePath,
      branchDeleted: res.branchDeleted
    });
  }
  return { ...res, taskId };
}

module.exports = {
  DEFAULT_TIMEOUT_SEC,
  startTask,
  runTask,
  waitTasks,
  cancelTask,
  pumpQueue,
  diffWorktree,
  applyWorktree,
  cleanupWorktree
};
