'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store.cjs');

const MAX_SWARMS = 30;
const MEMBER_COLORS = [
  '#38bdf8', // cyan
  '#e879f9', // fuchsia
  '#6366f1', // indigo
  '#facc15', // gold
  '#34d399', // emerald
  '#fb7185', // coral
  '#22d3ee', // aqua
  '#a78bfa', // violet
  '#fb923c', // orange
  '#4ade80'  // lime
];

function swarmsRoot(dataDir) {
  return path.join(store.resolveDataDir(dataDir), 'swarms');
}

function assertValidSwarmId(swarmId) {
  const raw = String(swarmId || '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    throw new Error(`非法的 swarmId: ${swarmId}`);
  }
  return store.safeId(raw);
}

function swarmDir(dataDir, swarmId) {
  const root = swarmsRoot(dataDir);
  const safe = assertValidSwarmId(swarmId);
  const dir = path.resolve(root, safe);
  const rel = path.relative(path.resolve(root), dir);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`swarmId 路径越界: ${swarmId}`);
  }
  return dir;
}

function swarmMetaFile(dataDir, swarmId) {
  return path.join(swarmDir(dataDir, swarmId), 'swarm.json');
}

function boardFile(dataDir, swarmId) {
  return path.join(swarmDir(dataDir, swarmId), 'board.jsonl');
}

function inboxFile(dataDir, swarmId) {
  return path.join(swarmDir(dataDir, swarmId), 'inbox.jsonl');
}

function memberLogFile(dataDir, swarmId, memberName) {
  return path.join(swarmDir(dataDir, swarmId), 'logs', `${store.safeId(memberName)}.jsonl`);
}

function pickMemberColor(existingCount = 0) {
  return MEMBER_COLORS[existingCount % MEMBER_COLORS.length];
}

function listSwarms(dataDir, { limit = 20 } = {}) {
  const root = swarmsRoot(dataDir);
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const list = [];
  for (const dirName of dirs) {
    const meta = store.readJsonSafe(path.join(root, dirName, 'swarm.json'));
    if (meta && meta.swarmId) list.push(meta);
  }
  list.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return list.slice(0, limit);
}

function getSwarm(dataDir, swarmId) {
  if (!swarmId) return null;
  return store.readJsonSafe(swarmMetaFile(dataDir, swarmId));
}

function saveSwarm(dataDir, swarm) {
  if (!swarm || !swarm.swarmId) throw new Error('saveSwarm requires swarm.swarmId');
  const next = {
    ...swarm,
    updatedAt: new Date().toISOString()
  };
  store.writeJsonAtomic(swarmMetaFile(dataDir, swarm.swarmId), next);
  return next;
}

function updateSwarm(dataDir, swarmId, mutator) {
  const swarm = getSwarm(dataDir, swarmId);
  if (!swarm) return null;
  const res = mutator(swarm);
  if (res === false) return swarm;
  recomputeGroupsAndProgress(swarm);
  return saveSwarm(dataDir, swarm);
}

function readBoardMaxSeq(fp) {
  try {
    const raw = fs.readFileSync(fp, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    let maxSeq = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj.seq === 'number') {
          if (obj.seq > maxSeq) maxSeq = obj.seq;
          // In append-only log, checking tail + max ensures monotonic seq even after historical collisions
        }
      } catch {}
    }
    return maxSeq;
  } catch {
    return 0;
  }
}

function pruneOldSwarms(dataDir) {
  const all = listSwarms(dataDir, { limit: 200 });
  if (all.length <= MAX_SWARMS) return;
  const excess = all.slice(MAX_SWARMS);
  for (const s of excess) {
    if (s.status === 'running' || s.status === 'paused') continue;
    const hasUncleanedWt = Object.values(s.members || {}).some(
      (m) => m && m.worktree && m.worktree.enabled && !m.worktree.cleaned
    );
    if (hasUncleanedWt) continue;
    try {
      fs.rmSync(swarmDir(dataDir, s.swarmId), { recursive: true, force: true });
    } catch {}
  }
}

function readBoard(dataDir, swarmId, { sinceSeq = 0, channel = '', member = '', limit = 0 } = {}) {
  const fp = boardFile(dataDir, swarmId);
  let raw = '';
  try {
    raw = fs.readFileSync(fp, 'utf8');
  } catch {
    return [];
  }
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const out = [];
  const since = Math.max(0, Number(sinceSeq) || 0);
  const ch = String(channel || '').trim();
  const mem = String(member || '').trim().toLowerCase();

  for (const line of lines) {
    try {
      const msg = JSON.parse(line);
      if (!msg || typeof msg.seq !== 'number') continue;
      if (msg.seq <= since) continue;
      if (ch && ch !== '*' && msg.channel !== ch) continue;
      if (mem && mem !== 'all') {
        const fromMatch = String(msg.from || '').toLowerCase() === mem;
        const toMatch = Array.isArray(msg.to) && msg.to.some((t) => String(t).toLowerCase() === mem || t === 'all');
        if (!fromMatch && !toMatch) continue;
      }
      out.push(msg);
    } catch {}
  }
  if (limit > 0 && out.length > limit) {
    return out.slice(-limit);
  }
  return out;
}

function stripCodeSpans(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
}

function extractMentions(text, explicitTo = []) {
  const set = new Set();
  if (Array.isArray(explicitTo)) {
    for (const item of explicitTo) {
      const clean = String(item || '').trim().replace(/^@+/, '').toLowerCase();
      if (clean) set.add(clean);
    }
  } else if (typeof explicitTo === 'string' && explicitTo.trim()) {
    for (const part of explicitTo.split(/[\s,]+/)) {
      const clean = part.trim().replace(/^@+/, '').toLowerCase();
      if (clean) set.add(clean);
    }
  }
  const re = /(?:^|[\s([{\uff08])@([a-z0-9][a-z0-9_-]{0,31})/gi;
  let m;
  const body = stripCodeSpans(text);
  while ((m = re.exec(body)) !== null) {
    set.add(m[1].toLowerCase());
  }
  return [...set];
}

function detectTag(text, explicitTag = '') {
  if (explicitTag) return String(explicitTag).trim().toLowerCase();
  const s = String(text || '').trim();
  const m = /^(?:@[a-z0-9][a-z0-9_-]{0,31}[\s,]*)*\[(done|blocked|stall)\]/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

function appendBoardMessage(dataDir, swarmId, { from, to = [], channel = 'main', tag = '', text = '', meta = null } = {}) {
  const swarm = getSwarm(dataDir, swarmId);
  if (!swarm) throw new Error(`未找到 Swarm: ${swarmId}`);
  const fp = boardFile(dataDir, swarmId);
  fs.mkdirSync(path.dirname(fp), { recursive: true });

  const boardMax = readBoardMaxSeq(fp);
  const nextSeq = Math.max(Number(swarm.lastSeq) || 0, boardMax) + 1;
  const mentions = extractMentions(text, to);
  const resolvedTag = detectTag(text, tag);
  const entry = {
    seq: nextSeq,
    ts: new Date().toISOString(),
    from: String(from || 'coordinator').trim().toLowerCase(),
    to: mentions,
    channel: String(channel || 'main').trim() || 'main',
    tag: resolvedTag,
    text: String(text || '').trim(),
    ...(meta ? { meta } : {})
  };

  fs.appendFileSync(fp, JSON.stringify(entry) + '\n', 'utf8');
  const updated = updateSwarm(dataDir, swarmId, (s) => {
    s.lastSeq = Math.max(Number(s.lastSeq) || 0, nextSeq);
    s.messageCount = s.lastSeq;
    if (entry.from === 'coordinator' && entry.text) {
      s.coordinatorLastSeq = nextSeq;
      s.coordinatorSummary = entry.text.slice(0, 220);
    } else if (s.members && s.members[entry.from]) {
      s.members[entry.from].lastSeq = nextSeq;
      s.members[entry.from].lastSummary = entry.text.slice(0, 220);
    }
  });
  return { message: entry, swarm: updated || swarm };
}

function appendMemberLog(dataDir, swarmId, memberName, event) {
  const fp = memberLogFile(dataDir, swarmId, memberName);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const entry = { ts: new Date().toISOString(), ...event };
  fs.appendFileSync(fp, JSON.stringify(entry) + '\n', 'utf8');
}

function readMemberLogs(dataDir, swarmId, memberName, { tail = 200 } = {}) {
  const fp = memberLogFile(dataDir, swarmId, memberName);
  let raw = '';
  try {
    raw = fs.readFileSync(fp, 'utf8');
  } catch {
    return [];
  }
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const slice = tail > 0 ? lines.slice(-tail) : lines;
  const out = [];
  for (const line of slice) {
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

function pushControlCommand(dataDir, swarmId, cmd) {
  const fp = inboxFile(dataDir, swarmId);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const entry = {
    id: `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    ts: new Date().toISOString(),
    ...cmd
  };
  fs.appendFileSync(fp, JSON.stringify(entry) + '\n', 'utf8');
  return entry;
}

function consumeControlCommands(dataDir, swarmId, lastProcessedId = '') {
  const fp = inboxFile(dataDir, swarmId);
  if (!fs.existsSync(fp)) return { commands: [], lastId: lastProcessedId };
  let raw = '';
  try {
    raw = fs.readFileSync(fp, 'utf8');
  } catch {
    return { commands: [], lastId: lastProcessedId };
  }
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const all = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj && obj.id) all.push(obj);
    } catch {}
  }
  if (!lastProcessedId) {
    return { commands: all, lastId: all.length ? all[all.length - 1].id : '' };
  }
  const idx = all.findIndex((c) => c.id === lastProcessedId);
  const fresh = idx >= 0 ? all.slice(idx + 1) : all;
  return { commands: fresh, lastId: all.length ? all[all.length - 1].id : lastProcessedId };
}

function recomputeGroupsAndProgress(swarm) {
  if (!swarm) return swarm;
  const membersMap = swarm.members || {};
  const membersList = Object.values(membersMap);
  const groups = Array.isArray(swarm.groups) ? swarm.groups : [];

  for (const g of groups) {
    const gMembers = membersList.filter((m) => m.groupId === g.id);
    g.memberNames = gMembers.map((m) => m.name);
    if (!g.manualProgress) {
      const total = Math.max(gMembers.length, Number(g.tasksTotal) || 0);
      const done = gMembers.filter((m) => m.status === 'done').length;
      g.tasksTotal = total || 1;
      g.tasksDone = Math.min(g.tasksTotal, done);
    }
    if (gMembers.some((m) => m.status === 'working' || m.status === 'queued')) {
      g.status = 'running';
    } else if (gMembers.some((m) => m.status === 'stalled' || m.status === 'error')) {
      g.status = 'stalled';
    } else if (g.tasksTotal > 0 && g.tasksDone >= g.tasksTotal && gMembers.length > 0) {
      g.status = 'completed';
    } else if (gMembers.length > 0) {
      g.status = 'waiting';
    } else {
      g.status = g.status || 'pending';
    }
  }

  let totalTasks = 0;
  let doneTasks = 0;
  if (groups.length > 0) {
    for (const g of groups) {
      totalTasks += Number(g.tasksTotal) || 0;
      doneTasks += Number(g.tasksDone) || 0;
    }
  } else {
    totalTasks = membersList.length;
    doneTasks = membersList.filter((m) => m.status === 'done').length;
  }
  swarm.progress = { done: doneTasks, total: totalTasks };
  swarm.totalTokens = membersList.reduce((acc, m) => acc + (Number(m.usage?.totalTokens) || 0), 0);
  return swarm;
}

function deleteSwarm(dataDir, swarmId) {
  let dir;
  try {
    dir = swarmDir(dataDir, swarmId);
  } catch (err) {
    return { ok: false, error: err?.message || '非法 swarmId' };
  }
  if (!fs.existsSync(dir)) return { ok: false, error: `未找到 Swarm: ${swarmId}` };
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
  return { ok: true, swarmId };
}

module.exports = {
  MEMBER_COLORS,
  pickMemberColor,
  listSwarms,
  getSwarm,
  saveSwarm,
  updateSwarm,
  pruneOldSwarms,
  readBoard,
  extractMentions,
  detectTag,
  appendBoardMessage,
  appendMemberLog,
  readMemberLogs,
  pushControlCommand,
  consumeControlCommands,
  recomputeGroupsAndProgress,
  deleteSwarm
};
