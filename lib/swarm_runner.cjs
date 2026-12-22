'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');

const store = require('./store.cjs');
const config = require('./config.cjs');
const directRunner = require('./direct_runner.cjs');
const worktree = require('./worktree.cjs');
const swarmStore = require('./swarm_store.cjs');

const RESERVED_NAMES = new Set(['all', 'coordinator', 'user', 'system']);

// Runtime state per active swarm (keyed by `${dataDir}::${swarmId}`)
const runtimeSwarms = new Map();

function rtKey(dataDir, swarmId) {
  return `${store.resolveDataDir(dataDir)}::${swarmId}`;
}

function ensureRuntime(dataDir, swarmId, overrides = {}) {
  const key = rtKey(dataDir, swarmId);
  let rt = runtimeSwarms.get(key);
  if (!rt) {
    rt = {
      dataDir: store.resolveDataDir(dataDir),
      swarmId,
      activeMembers: new Map(), // name -> { abortController, promise }
      wakeQueue: [], // { name, prompt, seq }
      emitter: new EventEmitter(),
      fetchImpl: overrides.fetchImpl || globalThis.fetch,
      retryBaseDelayMs: overrides.retryBaseDelayMs,
      lastInboxId: '',
      inboxTimer: null
    };
    rt.emitter.setMaxListeners(50);
    runtimeSwarms.set(key, rt);
  } else {
    if (overrides.fetchImpl) rt.fetchImpl = overrides.fetchImpl;
    if (overrides.retryBaseDelayMs !== undefined) rt.retryBaseDelayMs = overrides.retryBaseDelayMs;
  }
  ensureInboxPoller(rt);
  return rt;
}

function ensureInboxPoller(rt) {
  if (rt.inboxTimer) return;
  rt.inboxTimer = setInterval(() => {
    try {
      const swarm = swarmStore.getSwarm(rt.dataDir, rt.swarmId);
      if (!swarm || swarm.status === 'stopped' || swarm.status === 'completed') {
        if (rt.activeMembers.size === 0 && rt.wakeQueue.length === 0) {
          clearInterval(rt.inboxTimer);
          rt.inboxTimer = null;
        }
        return;
      }
      const { commands, lastId } = swarmStore.consumeControlCommands(rt.dataDir, rt.swarmId, rt.lastInboxId);
      rt.lastInboxId = lastId;
      for (const cmd of commands) {
        handleInboxCommand(rt, cmd);
      }
    } catch {}
  }, 450);
  if (typeof rt.inboxTimer.unref === 'function') rt.inboxTimer.unref();
}

function handleInboxCommand(rt, cmd) {
  if (!cmd || !cmd.type) return;
  if (cmd.type === 'post') {
    postMessageToSwarm(rt.dataDir, rt.swarmId, {
      from: cmd.from || 'coordinator',
      to: cmd.to || [],
      channel: cmd.channel || 'main',
      text: cmd.text || '',
      tag: cmd.tag || ''
    });
  } else if (cmd.type === 'pause') {
    pauseSwarm(rt.dataDir, rt.swarmId);
  } else if (cmd.type === 'resume') {
    resumeSwarm(rt.dataDir, rt.swarmId);
  } else if (cmd.type === 'stop') {
    stopSwarm(rt.dataDir, rt.swarmId);
  } else if (cmd.type === 'kill_member' && cmd.member) {
    killMember(rt.dataDir, rt.swarmId, cmd.member);
  } else if (cmd.type === 'switch_model' && cmd.member) {
    switchMemberModel(rt.dataDir, rt.swarmId, cmd.member, {
      providerId: cmd.providerId,
      model: cmd.model,
      reasoningEffort: cmd.reasoningEffort
    });
  }
}

function validateMemberName(raw) {
  const name = String(raw || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name)) {
    throw new Error(`成员名称 "${raw}" 无效：仅允许小写字母/数字开头，1~24 位 a-z, 0-9, -, _`);
  }
  if (RESERVED_NAMES.has(name)) {
    throw new Error(`成员名称 "${name}" 为系统保留名，请更换其他名称`);
  }
  return name;
}

function createSwarm(opts = {}) {
  const dataDir = store.resolveDataDir(opts.dataDir);
  const title = String(opts.title || '').trim();
  if (!title) throw new Error('Swarm title 不能为空');
  const goal = String(opts.goal || title).trim();
  const cwd = path.resolve(String(opts.cwd || process.cwd()));
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`工作目录不存在: ${cwd}`);
  }

  const cfg = config.loadConfig(dataDir);
  const swarmId = `swm-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const rawGroups = Array.isArray(opts.groups) ? opts.groups : [];
  const groups = rawGroups.map((g, idx) => {
    const id = String(g?.id || `group-${idx + 1}`).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    return {
      id: id || `group-${idx + 1}`,
      title: String(g?.title || g?.name || `线程 ${idx + 1}`).trim(),
      summary: String(g?.summary || '').trim(),
      status: 'pending',
      tasksTotal: Math.max(0, Number(g?.tasksTotal) || 0),
      tasksDone: 0,
      manualProgress: false,
      memberNames: []
    };
  });

  const limits = {
    maxTotalTurns: Math.min(100, Math.max(4, Number(opts.limits?.maxTotalTurns) || cfg.swarmDefaults.maxTotalTurns)),
    maxMemberTurns: Math.min(30, Math.max(1, Number(opts.limits?.maxMemberTurns) || cfg.swarmDefaults.maxMemberTurns)),
    pingPongThreshold: Math.min(10, Math.max(2, Number(opts.limits?.pingPongThreshold) || cfg.swarmDefaults.pingPongThreshold)),
    defaultWorktree: opts.limits?.defaultWorktree !== undefined
      ? Boolean(opts.limits.defaultWorktree)
      : cfg.swarmDefaults.defaultWorktree
  };

  const now = new Date().toISOString();
  const coordinatorModel = String(opts.coordinatorModel || 'Antigravity Coordinator').trim();
  const detectedCoordFamily = opts.coordinatorFamily && ['queen', 'deepseek', 'gpt', 'claude', 'gemini', 'bee'].includes(opts.coordinatorFamily)
    ? opts.coordinatorFamily
    : config.detectModelFamily(coordinatorModel);
  const coordinatorFamily = detectedCoordFamily === 'bee' ? 'queen' : detectedCoordFamily;

  const swarm = {
    swarmId,
    ownerPid: process.pid,
    title,
    goal,
    cwd,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    finishedAt: '',
    coordinatorModel,
    coordinatorFamily,
    coordinatorSummary: String(opts.coordinatorSummary || goal).slice(0, 220),
    coordinatorLastSeq: 0,
    lastSeq: 0,
    messageCount: 0,
    totalTurns: 0,
    totalTokens: 0,
    progress: { done: 0, total: 0 },
    limits,
    groups,
    members: {},
    stallReason: ''
  };

  swarmStore.recomputeGroupsAndProgress(swarm);
  swarmStore.saveSwarm(dataDir, swarm);
  swarmStore.pruneOldSwarms(dataDir);
  ensureRuntime(dataDir, swarmId, { fetchImpl: opts.fetchImpl, retryBaseDelayMs: opts.retryBaseDelayMs });
  return swarm;
}

function buildSwarmToolsDef() {
  return [
    {
      type: 'function',
      function: {
        name: 'post_message',
        description: 'Post a message to the shared swarm message board. Use @member_name or @all to wake peers, or @coordinator [done] when your assignment is finished.',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Message content. Include @name mentions to wake target peers, or start with [done] / [blocked].' },
            to: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of target member names (without @), e.g. ["verifier"] or ["coordinator"]'
            },
            channel: { type: 'string', description: 'Optional channel name (default "main")' }
          },
          required: ['text']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_board',
        description: 'Read messages from the shared swarm message board.',
        parameters: {
          type: 'object',
          properties: {
            since_seq: { type: 'number', description: 'Only return messages with seq > since_seq (default 0)' },
            limit: { type: 'number', description: 'Max number of recent messages to return (default 20)' },
            channel: { type: 'string', description: 'Optional channel filter ("*" for all)' }
          }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'list_members',
        description: 'List all swarm members, their roles, models, statuses, groups, and latest summaries.',
        parameters: {
          type: 'object',
          properties: {}
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_member_diff',
        description: 'Read-only inspection of another member\'s git worktree diff and changed files (ideal for verifiers reviewing authors).',
        parameters: {
          type: 'object',
          properties: {
            member: { type: 'string', description: 'Target member name (without @)' }
          },
          required: ['member']
        }
      }
    }
  ];
}

function buildSwarmExtraSystemPrompt(swarm, member) {
  const peerList = Object.values(swarm.members || {})
    .map((m) => `- @${m.name} (${m.role}, model=${m.model}, status=${m.status}${m.description ? `, ${m.description}` : ''})`)
    .join('\n');

  return [
    `# Swarm Collaboration Protocol`,
    `You are member \`@${member.name}\` (role: \`${member.role}\`) inside swarm "${swarm.title}".`,
    `Swarm Goal: ${swarm.goal}`,
    member.description ? `Your Responsibility: ${member.description}` : '',
    `Current Team Members:\n${peerList || '(none yet)'}`,
    '',
    'Communication Rules:',
    '- Use `post_message` to communicate with `@coordinator` or peers (`@member_name`).',
    '- When you finish a deliverable that needs review, call `post_message` mentioning `@verifier` (or the designated reviewer) with a clear summary of files changed.',
    '- When your entire assigned task is complete and verified (or ready for coordinator acceptance), post `@coordinator [done] <concise summary>` using `post_message`.',
    '- If blocked, post `@coordinator [blocked] <exact reason>`.',
    '- NEVER engage in pointless pleasantries or endless back-and-forth `@mentions` without concrete file edits or new findings.',
    '- If you are a verifier, use `read_member_diff` to inspect an author\'s changes and report concrete defects with file paths and line numbers back to `@<author>`.'
  ].filter(Boolean).join('\n');
}

function addMember(opts = {}) {
  const dataDir = store.resolveDataDir(opts.dataDir);
  const swarmId = String(opts.swarmId || '').trim();
  const swarm = swarmStore.getSwarm(dataDir, swarmId);
  if (!swarm) throw new Error(`未找到 Swarm: ${swarmId}`);
  if (swarm.status === 'stopped') throw new Error('Swarm 已停止，无法添加新成员');

  const name = validateMemberName(opts.name);
  if (swarm.members[name]) {
    throw new Error(`成员 @${name} 已存在，请使用不同名称`);
  }

  const cfg = config.loadConfig(dataDir);
  const role = ['author', 'verifier', 'planner', 'custom'].includes(opts.role) ? opts.role : 'author';
  const readOnly = opts.readOnly !== undefined ? Boolean(opts.readOnly) : (role === 'verifier');
  const providerId = String(opts.providerId || opts.provider || cfg.defaultProviderId || '').trim();
  const auth = config.resolveProviderAuth(dataDir, {
    providerId,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model
  });
  if (!auth.apiKey && !auth.isLocal) {
    throw new Error(`Provider "${auth.providerName}" 未配置 API Key，请先在看板「模型库 Providers」中配置。`);
  }

  const model = String(opts.model || auth.model || cfg.defaultModel).trim();
  const family = opts.family && ['deepseek', 'gpt', 'claude', 'gemini', 'bee'].includes(opts.family)
    ? opts.family
    : config.detectModelFamily(model, auth.providerId);
  const rawEffort = cfg.lockReasoningEffort
    ? cfg.reasoningEffort
    : String(opts.reasoningEffort || cfg.reasoningEffort || config.DEFAULT_EFFORT).trim();
  const reasoningEffort = config.VALID_EFFORTS.includes(rawEffort) ? rawEffort : config.DEFAULT_EFFORT;
  const language = config.VALID_LANGUAGES.includes(opts.language) ? opts.language : (cfg.language || config.DEFAULT_LANGUAGE);
  const allowShell = Boolean(opts.allowShell);
  const maxSteps = Math.min(60, Math.max(1, Number(opts.maxSteps) || cfg.maxSteps || config.DEFAULT_MAX_STEPS));

  // Ensure group exists or create default group if needed
  let groupId = String(opts.groupId || '').trim();
  if (groupId) {
    if (!swarm.groups.some((g) => g.id === groupId)) {
      swarm.groups.push({
        id: groupId,
        title: String(opts.groupTitle || groupId).trim(),
        summary: String(opts.groupSummary || opts.description || '').trim(),
        status: 'pending',
        tasksTotal: 1,
        tasksDone: 0,
        manualProgress: false,
        memberNames: []
      });
    }
  } else if (swarm.groups.length > 0) {
    groupId = swarm.groups[0].id;
  } else {
    groupId = 'default';
    swarm.groups.push({
      id: 'default',
      title: swarm.title,
      summary: swarm.goal,
      status: 'pending',
      tasksTotal: 1,
      tasksDone: 0,
      manualProgress: false,
      memberNames: []
    });
  }

  // Worktree isolation for writable members
  const wantWorktree = opts.worktree !== undefined
    ? Boolean(opts.worktree)
    : (!readOnly && swarm.limits.defaultWorktree);

  let wtInfo = null;
  let wtWarning = '';
  if (wantWorktree) {
    try {
      wtInfo = worktree.createWorktree(swarm.cwd, dataDir, `${swarmId}-${name}`, 'osw-sw');
    } catch (err) {
      wtWarning = err?.message || '无法创建 worktree，已降级为共享目录';
    }
  }

  const memberCount = Object.keys(swarm.members).length;
  const now = new Date().toISOString();
  const member = {
    name,
    role,
    readOnly,
    description: String(opts.description || '').trim(),
    groupId,
    providerId: auth.providerId,
    providerName: auth.providerName,
    baseUrlOverride: opts.baseUrl || '',
    apiKeyOverride: opts.apiKey || '',
    model,
    family,
    reasoningEffort,
    language,
    allowShell,
    maxSteps,
    color: opts.color || swarmStore.pickMemberColor(memberCount),
    status: 'waiting',
    activity: 'idle',
    sessionId: `sw-${swarmId}-${name}-${crypto.randomBytes(2).toString('hex')}`,
    worktree: wtInfo,
    worktreeWarning: wtWarning,
    turnCount: 0,
    noChangeStreak: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastSummary: '',
    changedFiles: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
    createdAt: now,
    updatedAt: now,
    error: ''
  };

  swarm.members[name] = member;
  swarmStore.recomputeGroupsAndProgress(swarm);
  swarmStore.saveSwarm(dataDir, swarm);

  const rt = ensureRuntime(dataDir, swarmId, {
    fetchImpl: opts.fetchImpl,
    retryBaseDelayMs: opts.retryBaseDelayMs
  });

  const brief = String(opts.brief || '').trim();
  let initialMessage = null;
  if (brief) {
    const prefixed = brief.startsWith(`@${name}`) ? brief : `@${name} ${brief}`;
    const res = postMessageToSwarm(dataDir, swarmId, {
      from: 'coordinator',
      to: [name],
      wakeTargets: [name],
      channel: opts.channel || 'main',
      text: prefixed
    });
    initialMessage = res.message;
  }

  rt.emitter.emit('update', { type: 'member_added', member: name });
  return {
    swarm: swarmStore.getSwarm(dataDir, swarmId),
    member: swarmStore.getSwarm(dataDir, swarmId)?.members?.[name] || member,
    initialMessage
  };
}

function enqueueMemberWake(rt, memberName, triggerMsg, { resetStall = false } = {}) {
  const swarm = swarmStore.getSwarm(rt.dataDir, rt.swarmId);
  if (!swarm || swarm.status === 'stopped') return false;
  if (swarm.status === 'paused') return false;

  const member = swarm.members[memberName];
  if (!member || member.status === 'killed') return false;

  if (resetStall) {
    swarmStore.updateSwarm(rt.dataDir, rt.swarmId, (s) => {
      const m = s.members?.[memberName];
      if (!m) return false;
      m.noChangeStreak = 0;
      m.error = '';
      if (s.status === 'stalled' || s.status === 'completed') {
        s.status = 'running';
        s.stallReason = '';
      }
      if (m.turnCount >= s.limits.maxMemberTurns) {
        s.limits.maxMemberTurns = m.turnCount + 2;
      }
      if (s.totalTurns >= s.limits.maxTotalTurns) {
        s.limits.maxTotalTurns = s.totalTurns + 4;
      }
    });
  } else {
    // Hard circuit-breakers for peer-to-peer wakes
    if (swarm.totalTurns >= swarm.limits.maxTotalTurns) {
      triggerSwarmStall(rt, `已达到蜂群总唤醒上限 (${swarm.limits.maxTotalTurns} 轮)，已自动熔断防止烧额度。可在看板人工插话继续或结束蜂群。`);
      return false;
    }
    if (member.turnCount >= swarm.limits.maxMemberTurns) {
      member.status = 'stalled';
      member.activity = 'stalled';
      member.error = `已达到单成员最大唤醒轮数 (${swarm.limits.maxMemberTurns})`;
      swarmStore.recomputeGroupsAndProgress(swarm);
      swarmStore.saveSwarm(rt.dataDir, swarm);
      swarmStore.appendBoardMessage(rt.dataDir, rt.swarmId, {
        from: 'system',
        to: ['coordinator'],
        tag: 'stall',
        text: `@coordinator [stall] 成员 @${memberName} 已达单成员轮数上限 (${swarm.limits.maxMemberTurns})，已暂停其自动唤醒，请介入审查或人工指派。`
      });
      rt.emitter.emit('update', { type: 'stall', member: memberName });
      return false;
    }
  }

  const prompt = [
    `[Swarm 消息板新消息 #${triggerMsg.seq} 来自 @${triggerMsg.from} (频道 #${triggerMsg.channel})]`,
    triggerMsg.text,
    '',
    '请先按需读取相关文件或调用 read_board，完成你的本轮职责后，通过 post_message 向目标成员（@name）或 @coordinator 汇报结果。'
  ].join('\n');

  // If member is already queued, append prompt context to its queued item instead of duplicating
  const existingQ = rt.wakeQueue.find((q) => q.name === memberName);
  if (existingQ) {
    existingQ.prompt += `\n\n---\n${prompt}`;
    existingQ.seq = triggerMsg.seq;
    return true;
  }

  if (member.status !== 'working') {
    swarmStore.updateSwarm(rt.dataDir, rt.swarmId, (s) => {
      const m = s.members?.[memberName];
      if (!m || m.status === 'working' || m.status === 'killed') return false;
      m.status = 'queued';
      m.activity = 'queued';
      m.updatedAt = new Date().toISOString();
    });
  }

  rt.wakeQueue.push({ name: memberName, prompt, seq: triggerMsg.seq });
  pumpSwarmQueue(rt);
  return true;
}

function triggerSwarmStall(rt, reason) {
  const swarm = swarmStore.getSwarm(rt.dataDir, rt.swarmId);
  if (!swarm || swarm.status === 'stalled' || swarm.status === 'stopped') return;
  rt.wakeQueue = [];
  swarmStore.updateSwarm(rt.dataDir, rt.swarmId, (s) => {
    s.status = 'stalled';
    s.stallReason = reason;
  });
  swarmStore.appendBoardMessage(rt.dataDir, rt.swarmId, {
    from: 'system',
    to: ['coordinator'],
    tag: 'stall',
    text: `@coordinator [stall] ${reason}`
  });
  rt.emitter.emit('update', { type: 'stall', reason });
}

function pumpSwarmQueue(rt) {
  const swarm = swarmStore.getSwarm(rt.dataDir, rt.swarmId);
  if (!swarm || swarm.status === 'paused' || swarm.status === 'stopped' || swarm.status === 'stalled') return;
  const cfg = config.loadConfig(rt.dataDir);
  const limit = cfg.maxConcurrency;

  let i = 0;
  while (i < rt.wakeQueue.length) {
    if (limit > 0 && rt.activeMembers.size >= limit) break;
    const item = rt.wakeQueue[i];
    // Never run two turns of the exact same member concurrently
    if (rt.activeMembers.has(item.name)) {
      i += 1;
      continue;
    }
    rt.wakeQueue.splice(i, 1);
    runMemberTurn(rt, item.name, item.prompt, item.seq);
  }
}

function runMemberTurn(rt, memberName, promptText, triggerSeq) {
  const dataDir = rt.dataDir;
  const swarmId = rt.swarmId;
  const swarm = swarmStore.getSwarm(dataDir, swarmId);
  if (!swarm || swarm.status === 'stopped' || swarm.status === 'paused') return;
  const member = swarm.members[memberName];
  if (!member || member.status === 'killed') return;

  const abortController = new AbortController();
  const activeEntry = { abortController, promise: null };

  const turnPromise = (async () => {
    try {
      let curMemSnapshot = null;
      let curSwarmSnapshot = null;
      const started = swarmStore.updateSwarm(dataDir, swarmId, (s) => {
        const m = s.members?.[memberName];
        if (!m || m.status === 'killed') return false;
        s.ownerPid = process.pid;
        s.totalTurns = (Number(s.totalTurns) || 0) + 1;
        m.turnCount = (Number(m.turnCount) || 0) + 1;
        m.status = 'working';
        m.activity = 'thinking';
        m.error = '';
        m.updatedAt = new Date().toISOString();
        curMemSnapshot = { ...m };
        curSwarmSnapshot = s;
      });
      if (!started || !curMemSnapshot) return;
      const curSwarm = curSwarmSnapshot;
      const curMem = curMemSnapshot;
      rt.emitter.emit('update', { type: 'member_working', member: memberName });

    const execCwd = curMem.worktree?.enabled && !curMem.worktree.cleaned && fs.existsSync(curMem.worktree.execCwd)
      ? curMem.worktree.execCwd
      : curSwarm.cwd;
    const gitCwd = curMem.worktree?.enabled && !curMem.worktree.cleaned && fs.existsSync(curMem.worktree.worktreePath)
      ? curMem.worktree.worktreePath
      : curSwarm.cwd;

    const beforeSnap = await worktree.captureGitSnapshot(gitCwd);
    const auth = config.resolveProviderAuth(dataDir, {
      providerId: curMem.providerId,
      baseUrl: curMem.baseUrlOverride || undefined,
      apiKey: curMem.apiKeyOverride || undefined,
      model: curMem.model
    });

    let postedThisTurn = false;
    let postedDoneTag = false;
    let postedPeerWake = false;
    const pendingPeerMessages = [];

    const extraToolHandler = async (toolName, args) => {
      if (toolName === 'post_message') {
        const text = String(args?.text || '').trim();
        if (!text) return 'Error: post_message 需要非空 text';
        const channel = String(args?.channel || 'main').trim() || 'main';
        const to = Array.isArray(args?.to) ? args.to : [];
        const { message } = swarmStore.appendBoardMessage(dataDir, swarmId, {
          from: memberName,
          to,
          channel,
          text,
          meta: { model: curMem.model, turn: curMem.turnCount }
        });
        postedThisTurn = true;
        if (message.tag === 'done') postedDoneTag = true;
        pendingPeerMessages.push(message);
        rt.emitter.emit('update', { type: 'board_message', message });
        return JSON.stringify({ ok: true, seq: message.seq, to: message.to, tag: message.tag });
      }
      if (toolName === 'read_board') {
        const since = Number(args?.since_seq) || 0;
        const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20));
        const channel = String(args?.channel || '');
        const msgs = swarmStore.readBoard(dataDir, swarmId, { sinceSeq: since, channel, limit });
        return JSON.stringify({ count: msgs.length, messages: msgs });
      }
      if (toolName === 'list_members') {
        const latest = swarmStore.getSwarm(dataDir, swarmId);
        const list = Object.values(latest?.members || {}).map((m) => ({
          name: m.name,
          role: m.role,
          groupId: m.groupId,
          model: m.model,
          status: m.status,
          hasWorktree: Boolean(m.worktree?.enabled && !m.worktree.cleaned),
          changedFiles: m.changedFiles || [],
          lastSummary: m.lastSummary || ''
        }));
        return JSON.stringify({ members: list });
      }
      if (toolName === 'read_member_diff') {
        const target = String(args?.member || '').trim().replace(/^@+/, '').toLowerCase();
        const latest = swarmStore.getSwarm(dataDir, swarmId);
        const targetMem = latest?.members?.[target];
        if (!targetMem) return `Error: 未找到成员 @${target}`;
        if (!targetMem.worktree || !targetMem.worktree.enabled) {
          return JSON.stringify({
            ok: true,
            member: target,
            note: '该成员未使用独立 worktree，直接在共享工作目录修改，请使用 read_file 检查其修改文件。',
            changedFiles: targetMem.changedFiles || []
          });
        }
        const diffRes = worktree.diffWorktreeInfo(targetMem.worktree);
        return JSON.stringify(diffRes);
      }
      return undefined;
    };

    const extraSystemPrompt = buildSwarmExtraSystemPrompt(curSwarm, curMem);

    let res;
    try {
      res = await directRunner.runDirectAgent({
        taskId: null,
        persistTaskRecord: false,
        taskText: promptText,
        execCwd,
        dataDir,
        baseUrl: auth.baseUrl,
        apiKey: auth.apiKey,
        providerId: curMem.providerId,
        model: curMem.model,
        reasoningEffort: curMem.reasoningEffort,
        language: curMem.language,
        allowShell: curMem.allowShell,
        readOnly: curMem.readOnly,
        extraSystemPrompt,
        extraToolDefs: buildSwarmToolsDef(),
        extraToolHandler,
        sessionId: curMem.sessionId,
        maxSteps: curMem.maxSteps,
        timeoutSec: 300,
        retryBaseDelayMs: rt.retryBaseDelayMs,
        abortController,
        fetchImpl: rt.fetchImpl,
        onEvent: (ev) => {
          swarmStore.appendMemberLog(dataDir, swarmId, memberName, ev);
          const nextAct = ev.type === 'thinking' ? 'thinking' : (ev.type === 'tool_call' ? 'tool' : (ev.type === 'text' ? 'writing' : ''));
          if (nextAct) {
            swarmStore.updateSwarm(dataDir, swarmId, (s) => {
              const m = s.members?.[memberName];
              if (!m || m.status !== 'working' || m.activity === nextAct) return false;
              m.activity = nextAct;
            });
          }
        }
      });
    } catch (err) {
      res = {
        status: abortController.signal.aborted ? 'cancelled' : 'failed',
        exitCode: 1,
        sessionId: curMem.sessionId,
        finalText: '',
        toolCalls: [],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
        error: err?.message || String(err)
      };
    }

    const delta = await worktree.computeGitDelta(gitCwd, beforeSnap);

    // Auto-relay finalText to board if member forgot to call post_message
    if (!postedThisTurn && res.status === 'completed' && res.finalText) {
      const autoText = res.finalText.trim();
      const autoTo = swarmStore.extractMentions(autoText);
      const targetTo = autoTo.length ? autoTo : ['coordinator'];
      const { message } = swarmStore.appendBoardMessage(dataDir, swarmId, {
        from: memberName,
        to: targetTo,
        channel: 'main',
        text: autoText,
        meta: { model: curMem.model, turn: curMem.turnCount, autoRelayed: true }
      });
      if (message.tag === 'done') postedDoneTag = true;
      pendingPeerMessages.push(message);
      rt.emitter.emit('update', { type: 'board_message', message });
    }

    let failedErrMsg = '';
    const updatedAfter = swarmStore.updateSwarm(dataDir, swarmId, (s) => {
      const m = s.members?.[memberName];
      if (!m) return false;
      m.usage = {
        inputTokens: (Number(m.usage?.inputTokens) || 0) + (Number(res.usage?.inputTokens) || 0),
        outputTokens: (Number(m.usage?.outputTokens) || 0) + (Number(res.usage?.outputTokens) || 0),
        cacheReadTokens: (Number(m.usage?.cacheReadTokens) || 0) + (Number(res.usage?.cacheReadTokens) || 0),
        totalTokens: (Number(m.usage?.totalTokens) || 0) + (Number(res.usage?.totalTokens) || 0)
      };
      if (delta.changedFiles.length > 0) {
        m.changedFiles = [...new Set([...(m.changedFiles || []), ...delta.changedFiles])];
        m.noChangeStreak = 0;
      } else {
        m.noChangeStreak = (Number(m.noChangeStreak) || 0) + 1;
      }
      m.lastReadSeq = Math.max(Number(m.lastReadSeq) || 0, Number(triggerSeq) || 0, Number(s.lastSeq) || 0);
      m.updatedAt = new Date().toISOString();

      if (m.status !== 'killed') {
        if (res.status === 'cancelled') {
          m.status = s.status === 'stopped' ? 'stopped' : 'waiting';
          m.activity = 'idle';
        } else if (res.status === 'failed') {
          m.status = 'error';
          m.activity = 'error';
          m.error = res.error || '执行失败';
          failedErrMsg = m.error;
        } else if (postedDoneTag) {
          m.status = 'done';
          m.activity = 'done';
        } else {
          m.status = 'waiting';
          m.activity = 'idle';
        }
      }
    });

    if (failedErrMsg) {
      swarmStore.appendBoardMessage(dataDir, swarmId, {
        from: 'system',
        to: ['coordinator'],
        tag: 'stall',
        text: `@coordinator [stall] 成员 @${memberName} 执行失败：${failedErrMsg}`
      });
    }

    if (updatedAfter && updatedAfter.members?.[memberName]) {
      const latestForWake = swarmStore.getSwarm(dataDir, swarmId);
      const latestMem = latestForWake?.members?.[memberName];
      const peerMentions = [];
      for (const m of pendingPeerMessages) {
        for (const target of m.to || []) {
          if (target === 'all') {
            for (const otherName of Object.keys(latestForWake.members || {})) {
              if (otherName !== memberName) peerMentions.push({ name: otherName, msg: m });
            }
          } else if (target !== memberName && latestForWake.members?.[target]) {
            peerMentions.push({ name: target, msg: m });
          }
        }
      }

      if (peerMentions.length > 0) {
        postedPeerWake = true;
        const streak = Number(latestMem?.noChangeStreak) || 0;
        const threshold = latestForWake.limits.pingPongThreshold || 3;
        if (!latestMem.readOnly && streak >= threshold) {
          triggerSwarmStall(
            rt,
            `检测到 @${memberName} 连续 ${streak} 轮无代码改动却持续 @ 同伴（乒乓死循环保护），已自动熔断等待人工/主控介入。`
          );
        } else {
          const seen = new Set();
          for (const pm of peerMentions) {
            if (seen.has(pm.name)) continue;
            seen.add(pm.name);
            enqueueMemberWake(rt, pm.name, pm.msg, { resetStall: false });
          }
        }
      }
    }

    } finally {
      if (rt.activeMembers.get(memberName) === activeEntry) {
        rt.activeMembers.delete(memberName);
      }
      pumpSwarmQueue(rt);

      const finalSwarm = swarmStore.getSwarm(dataDir, swarmId);
      if (finalSwarm && finalSwarm.status === 'running') {
        const mems = Object.values(finalSwarm.members || {});
        const anyBusy = mems.some((m) => m.status === 'working' || m.status === 'queued') || rt.activeMembers.size > 0 || rt.wakeQueue.length > 0;
        const allDone = mems.length > 0 && mems.every((m) => m.status === 'done' || m.status === 'killed');
        if (!anyBusy && allDone) {
          swarmStore.updateSwarm(dataDir, swarmId, (s) => {
            s.status = 'completed';
            s.finishedAt = new Date().toISOString();
          });
          rt.emitter.emit('update', { type: 'swarm_completed' });
        } else if (!anyBusy) {
          rt.emitter.emit('update', { type: 'all_idle' });
        }
      }
      rt.emitter.emit('update', { type: 'member_turn_end', member: memberName });
    }
  })();

  turnPromise.catch(() => {});
  activeEntry.promise = turnPromise;
  rt.activeMembers.set(memberName, activeEntry);
}

function postMessageToSwarm(dataDir, swarmId, { from = 'coordinator', to = [], wakeTargets = null, channel = 'main', tag = '', text = '' } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) throw new Error(`未找到 Swarm: ${swarmId}`);
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('消息内容不能为空');

  const sender = String(from || 'coordinator').trim().toLowerCase();
  const { message, swarm: updated } = swarmStore.appendBoardMessage(resolvedDir, swarmId, {
    from: sender,
    to,
    channel,
    tag,
    text: cleanText
  });

  const rt = ensureRuntime(resolvedDir, swarmId);
  const isAuthority = sender === 'coordinator' || sender === 'user';

  if (message.tag === 'done' && isAuthority && message.to.length === 0) {
    updated.status = 'completed';
    updated.finishedAt = new Date().toISOString();
    swarmStore.recomputeGroupsAndProgress(updated);
    swarmStore.saveSwarm(resolvedDir, updated);
    rt.emitter.emit('update', { type: 'swarm_completed', message });
    return { ok: true, message, woken: [] };
  }

  const targetsToWake = Array.isArray(wakeTargets) ? wakeTargets : message.to;
  const woken = [];
  for (const target of targetsToWake) {
    if (target === 'all') {
      for (const mName of Object.keys(updated.members || {})) {
        if (mName !== sender && enqueueMemberWake(rt, mName, message, { resetStall: isAuthority })) {
          woken.push(mName);
        }
      }
    } else if (updated.members?.[target]) {
      if (enqueueMemberWake(rt, target, message, { resetStall: isAuthority })) {
        woken.push(target);
      }
    }
  }

  rt.emitter.emit('update', { type: 'board_message', message, woken });
  return { ok: true, message, woken };
}

async function waitSwarm(dataDir, swarmId, { sinceSeq = 0, timeoutSec = 60, waitFor = 'all_idle' } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) throw new Error(`未找到 Swarm: ${swarmId}`);

  const rt = ensureRuntime(resolvedDir, swarmId);
  const timeoutMs = Math.min(120, Math.max(1, Number(timeoutSec) || 60)) * 1000;
  const deadline = Date.now() + timeoutMs;

  const checkDone = () => {
    const s = swarmStore.getSwarm(resolvedDir, swarmId);
    if (!s) return { satisfied: true, swarm: null, newMessages: [] };
    const newMessages = swarmStore.readBoard(resolvedDir, swarmId, { sinceSeq });
    const mems = Object.values(s.members || {});
    const busy = mems.some((m) => m.status === 'working' || m.status === 'queued') || rt.activeMembers.size > 0 || rt.wakeQueue.length > 0;

    if (s.status === 'completed' || s.status === 'stopped' || s.status === 'stalled' || s.status === 'paused') {
      return { satisfied: true, swarm: s, newMessages };
    }
    if (waitFor === 'any_message') {
      return { satisfied: newMessages.length > 0 || !busy, swarm: s, newMessages };
    }
    return { satisfied: !busy, swarm: s, newMessages };
  };

  let state = checkDone();
  let timedOut = false;

  while (!state.satisfied) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      break;
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        rt.emitter.off('update', finish);
        resolve();
      };
      rt.emitter.on('update', finish);
      const t = setTimeout(finish, Math.min(remaining, 1000));
    });
    state = checkDone();
  }

  return {
    timedOut,
    swarm: state.swarm,
    newMessages: state.newMessages
  };
}

function updateGroup(dataDir, swarmId, { groupId, title, summary, status, tasksTotal, tasksDone } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) throw new Error(`未找到 Swarm: ${swarmId}`);
  const gid = String(groupId || '').trim();
  if (!gid) throw new Error('groupId 不能为空');
  let g = swarm.groups.find((x) => x.id === gid);
  if (!g) {
    g = { id: gid, title: title || gid, summary: summary || '', status: 'pending', tasksTotal: 1, tasksDone: 0, manualProgress: false, memberNames: [] };
    swarm.groups.push(g);
  }
  if (title !== undefined) g.title = String(title).trim();
  if (summary !== undefined) g.summary = String(summary).trim();
  if (status !== undefined) g.status = String(status).trim();
  if (tasksTotal !== undefined) {
    g.tasksTotal = Math.max(0, Number(tasksTotal) || 0);
    g.manualProgress = true;
  }
  if (tasksDone !== undefined) {
    g.tasksDone = Math.max(0, Number(tasksDone) || 0);
    g.manualProgress = true;
  }
  swarmStore.recomputeGroupsAndProgress(swarm);
  return swarmStore.saveSwarm(resolvedDir, swarm);
}

function switchMemberModel(dataDir, swarmId, memberName, { providerId, model, reasoningEffort } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  const name = String(memberName || '').trim().replace(/^@+/, '').toLowerCase();
  const mem = swarm.members[name];
  if (!mem) return { ok: false, error: `未找到成员 @${name}` };

  const cfg = config.loadConfig(resolvedDir);
  const nextProviderId = String(providerId || mem.providerId || cfg.defaultProviderId).trim();
  const prov = cfg.providers.find((p) => p.id === nextProviderId);
  const nextModel = String(model || prov?.defaultModel || mem.model).trim();
  mem.providerId = nextProviderId;
  mem.providerName = prov?.name || nextProviderId;
  mem.baseUrlOverride = '';
  mem.apiKeyOverride = '';
  mem.model = nextModel;
  mem.family = config.detectModelFamily(nextModel, nextProviderId);
  if (config.VALID_EFFORTS.includes(reasoningEffort)) {
    mem.reasoningEffort = reasoningEffort;
  }
  mem.updatedAt = new Date().toISOString();
  swarmStore.saveSwarm(resolvedDir, swarm);
  swarmStore.appendBoardMessage(resolvedDir, swarmId, {
    from: 'system',
    to: [],
    tag: 'system',
    text: `成员 @${name} 已热切换模型为 ${mem.providerName} / ${mem.model}`
  });
  return { ok: true, member: mem };
}

function setCoordinatorModel(dataDir, swarmId, { coordinatorModel, coordinatorFamily } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  if (coordinatorModel !== undefined) {
    swarm.coordinatorModel = String(coordinatorModel || '').trim() || 'Antigravity Coordinator';
  }
  if (coordinatorFamily && ['queen', 'deepseek', 'gpt', 'claude', 'gemini', 'bee'].includes(coordinatorFamily)) {
    swarm.coordinatorFamily = coordinatorFamily === 'bee' ? 'queen' : coordinatorFamily;
  } else {
    const det = config.detectModelFamily(swarm.coordinatorModel);
    swarm.coordinatorFamily = det === 'bee' ? 'queen' : det;
  }
  swarmStore.saveSwarm(resolvedDir, swarm);
  return { ok: true, swarm };
}

function killMember(dataDir, swarmId, memberName) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  const name = String(memberName || '').trim().replace(/^@+/, '').toLowerCase();
  const mem = swarm.members[name];
  if (!mem) return { ok: false, error: `未找到成员 @${name}` };

  const rt = runtimeSwarms.get(rtKey(resolvedDir, swarmId));
  if (rt) {
    rt.wakeQueue = rt.wakeQueue.filter((q) => q.name !== name);
    const active = rt.activeMembers.get(name);
    if (active) {
      try { active.abortController?.abort(); } catch {}
      rt.activeMembers.delete(name);
    }
  }
  mem.status = 'killed';
  mem.activity = 'idle';
  mem.updatedAt = new Date().toISOString();
  swarmStore.recomputeGroupsAndProgress(swarm);
  swarmStore.saveSwarm(resolvedDir, swarm);
  return { ok: true, member: mem };
}

function pauseSwarm(dataDir, swarmId) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  swarm.status = 'paused';
  const rt = runtimeSwarms.get(rtKey(resolvedDir, swarmId));
  if (rt) {
    for (const [, active] of rt.activeMembers.entries()) {
      try { active.abortController?.abort(); } catch {}
    }
    rt.activeMembers.clear();
  }
  for (const m of Object.values(swarm.members || {})) {
    if (m.status === 'working' || m.status === 'queued') {
      m.status = 'waiting';
      m.activity = 'idle';
    }
  }
  swarmStore.recomputeGroupsAndProgress(swarm);
  swarmStore.saveSwarm(resolvedDir, swarm);
  return { ok: true, swarm };
}

function resumeSwarm(dataDir, swarmId) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  if (swarm.status === 'stopped') return { ok: false, error: '已停止的 Swarm 无法恢复' };
  swarm.status = 'running';
  swarm.stallReason = '';
  swarmStore.recomputeGroupsAndProgress(swarm);
  swarmStore.saveSwarm(resolvedDir, swarm);
  const rt = ensureRuntime(resolvedDir, swarmId);
  pumpSwarmQueue(rt);
  return { ok: true, swarm };
}

function stopSwarm(dataDir, swarmId) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  const rt = runtimeSwarms.get(rtKey(resolvedDir, swarmId));
  if (rt) {
    rt.wakeQueue = [];
    for (const [, active] of rt.activeMembers.entries()) {
      try { active.abortController?.abort(); } catch {}
    }
    rt.activeMembers.clear();
    if (rt.inboxTimer) {
      clearInterval(rt.inboxTimer);
      rt.inboxTimer = null;
    }
  }
  for (const m of Object.values(swarm.members || {})) {
    if (m.status === 'working' || m.status === 'queued' || m.status === 'waiting' || m.status === 'stalled') {
      m.status = 'stopped';
      m.activity = 'idle';
    }
  }
  swarm.status = 'stopped';
  swarm.finishedAt = new Date().toISOString();
  swarmStore.recomputeGroupsAndProgress(swarm);
  swarmStore.saveSwarm(resolvedDir, swarm);
  return { ok: true, swarm };
}

function diffMemberWorktree(dataDir, swarmId, memberName) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  const name = String(memberName || '').trim().replace(/^@+/, '').toLowerCase();
  const mem = swarm.members[name];
  if (!mem) return { ok: false, error: `未找到成员 @${name}` };
  const res = worktree.diffWorktreeInfo(mem.worktree);
  return res.ok ? { ...res, swarmId, member: name } : res;
}

function applyMemberWorktree(dataDir, swarmId, memberName, { cleanup = false, commitMessage } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  const name = String(memberName || '').trim().replace(/^@+/, '').toLowerCase();
  const mem = swarm.members[name];
  if (!mem) return { ok: false, error: `未找到成员 @${name}` };
  if (mem.status === 'working' || mem.status === 'queued') {
    return { ok: false, error: `成员 @${name} 仍在运行中，请等待或暂停后再合并` };
  }
  const res = worktree.applyWorktreeInfo(mem.worktree, {
    cleanup: false,
    commitMessage: commitMessage || `chore(agy-open-swarm): merge @${name} from ${swarmId}`
  });
  if (!res.ok) return res;
  let cleanupResult = null;
  if (cleanup) {
    cleanupResult = cleanupMemberWorktree(resolvedDir, swarmId, name, { deleteBranch: true });
  }
  return { ...res, swarmId, member: name, cleaned: Boolean(cleanupResult?.ok), cleanup: cleanupResult };
}

function cleanupMemberWorktree(dataDir, swarmId, memberName, { deleteBranch = true } = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const swarm = swarmStore.getSwarm(resolvedDir, swarmId);
  if (!swarm) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  const name = String(memberName || '').trim().replace(/^@+/, '').toLowerCase();
  const mem = swarm.members[name];
  if (!mem) return { ok: false, error: `未找到成员 @${name}` };
  if (mem.status === 'working' || mem.status === 'queued') {
    return { ok: false, error: `成员 @${name} 仍在运行中，请先停止后再清理 worktree` };
  }
  const res = worktree.cleanupWorktreeInfo(mem.worktree, { deleteBranch });
  if (res.ok && mem.worktree) {
    mem.worktree.cleaned = true;
    mem.worktree.cleanedAt = new Date().toISOString();
    swarmStore.saveSwarm(resolvedDir, swarm);
  }
  return { ...res, swarmId, member: name };
}

module.exports = {
  createSwarm,
  addMember,
  postMessageToSwarm,
  waitSwarm,
  updateGroup,
  switchMemberModel,
  setCoordinatorModel,
  killMember,
  pauseSwarm,
  resumeSwarm,
  stopSwarm,
  diffMemberWorktree,
  applyMemberWorktree,
  cleanupMemberWorktree
};
