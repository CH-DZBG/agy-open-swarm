'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_CANDIDATES = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
const PLUGIN_ID = 'agy-open-swarm';
const MAX_TASKS = 60;

function isDir(p) {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function resolveAppDataDir() {
  const envDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (envDir && isDir(envDir)) return envDir;
  const root = path.join(os.homedir(), '.gemini');
  for (const name of APP_CANDIDATES) {
    const dir = path.join(root, name);
    if (isDir(path.join(dir, 'brain'))) return dir;
  }
  return path.join(root, 'antigravity');
}

function resolveLegacyDshDataDir() {
  return path.join(resolveAppDataDir(), 'sidecar_data', 'dsh-worker', 'monitor', 'data');
}

function resolveDataDir(overrideDir) {
  const candidates = [
    overrideDir,
    process.env.AGY_OPEN_SWARM_DATA_DIR?.trim(),
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim(),
    path.join(resolveAppDataDir(), 'sidecar_data', PLUGIN_ID, 'monitor', 'data'),
    path.join(os.tmpdir(), PLUGIN_ID, 'data')
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {}
  }
  return os.tmpdir();
}

function safeId(id) {
  const cleaned = String(id || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    return `id_${Date.now().toString(36)}`;
  }
  return cleaned;
}

function tasksDir(dataDir) {
  return path.join(dataDir, 'tasks');
}

function taskFile(dataDir, taskId) {
  return path.join(tasksDir(dataDir), `${safeId(taskId)}.json`);
}

function logsDir(dataDir) {
  return path.join(dataDir, 'logs');
}

function logFile(dataDir, taskId) {
  return path.join(logsDir(dataDir), `${safeId(taskId)}.jsonl`);
}

function sessionsDir(dataDir) {
  return path.join(dataDir, 'sessions');
}

function sessionFile(dataDir, sessionId) {
  return path.join(sessionsDir(dataDir), `${safeId(sessionId)}.json`);
}

function cancelDir(dataDir) {
  return path.join(dataDir, 'cancel');
}

function cancelFlagFile(dataDir, taskId) {
  return path.join(cancelDir(dataDir), `${safeId(taskId)}.flag`);
}

function setCancelFlag(dataDir, taskId) {
  if (!taskId) return;
  const fp = cancelFlagFile(dataDir, taskId);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, new Date().toISOString(), 'utf8');
}

function hasCancelFlag(dataDir, taskId) {
  if (!taskId) return false;
  return fs.existsSync(cancelFlagFile(dataDir, taskId));
}

function clearCancelFlag(dataDir, taskId) {
  if (!taskId) return;
  try { fs.rmSync(cancelFlagFile(dataDir, taskId), { force: true }); } catch {}
}

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function writeJsonAtomic(filePath, value, opts = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', {
    encoding: 'utf8',
    ...(opts.mode ? { mode: opts.mode } : {})
  });
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (!retryable || attempt === maxAttempts) {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        throw err;
      }
      sleepSync(15 * attempt);
    }
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function isActiveStatus(status) {
  return status === 'running' || status === 'queued';
}

function readAllTasks(dataDir) {
  const dir = tasksDir(dataDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes('.tmp.'));
  } catch {
    return [];
  }
  const tasks = [];
  for (const name of files) {
    const item = readJsonSafe(path.join(dir, name));
    if (item && item.taskId) tasks.push(item);
  }
  return tasks;
}

function pruneOldTasks(dataDir) {
  const all = readAllTasks(dataDir).sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
  );
  if (all.length <= MAX_TASKS) return;

  const keep = all.slice(0, MAX_TASKS);
  const excess = all.slice(MAX_TASKS);
  const activeSessions = new Set(keep.map((t) => t.sessionId).filter(Boolean));
  for (const t of excess) {
    const hasUncleanedWt = Boolean(t.worktree && t.worktree.enabled && !t.worktree.cleaned);
    if (isActiveStatus(t.status) || hasUncleanedWt) {
      if (t.sessionId) activeSessions.add(t.sessionId);
      continue;
    }
    try { fs.rmSync(taskFile(dataDir, t.taskId), { force: true }); } catch {}
    try { fs.rmSync(logFile(dataDir, t.taskId), { force: true }); } catch {}
    clearCancelFlag(dataDir, t.taskId);
    if (t.sessionId && !activeSessions.has(t.sessionId)) {
      try { fs.rmSync(sessionFile(dataDir, t.sessionId), { force: true }); } catch {}
    }
  }
}

function listTasks(dataDir, { limit = 40, reconcile = false } = {}) {
  let tasks = readAllTasks(dataDir);
  if (reconcile) {
    tasks = tasks.map((t) => {
      if (t && isActiveStatus(t.status) && t.pid && !isPidAlive(t.pid)) {
        const updated = {
          ...t,
          status: 'interrupted',
          finishedAt: t.finishedAt || new Date().toISOString(),
          error: t.error || '子进程已不在运行'
        };
        try { writeJsonAtomic(taskFile(dataDir, t.taskId), updated); } catch {}
        return updated;
      }
      return t;
    });
  }
  return tasks
    .slice()
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, limit);
}

function getTask(dataDir, taskId, { reconcile = false } = {}) {
  const fp = taskFile(dataDir, taskId);
  let task = readJsonSafe(fp);
  if (!task) return null;
  if (reconcile && task.status && isActiveStatus(task.status) && task.pid && !isPidAlive(task.pid)) {
    task = {
      ...task,
      status: 'interrupted',
      finishedAt: task.finishedAt || new Date().toISOString(),
      error: task.error || '子进程已不在运行'
    };
    try { writeJsonAtomic(fp, task); } catch {}
  }
  return task;
}

function findTaskBySessionId(dataDir, sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const tasks = listTasks(dataDir, { limit: MAX_TASKS, reconcile: false });
  return tasks.find((t) => t.sessionId === sid) || null;
}

function upsertTask(dataDir, patch) {
  if (!patch || !patch.taskId) {
    throw new Error('upsertTask requires patch.taskId');
  }
  const fp = taskFile(dataDir, patch.taskId);
  const existing = readJsonSafe(fp);
  const record = existing ? { ...existing, ...patch } : { ...patch };
  writeJsonAtomic(fp, record);
  if (!existing) {
    try { pruneOldTasks(dataDir); } catch {}
  }
  return record;
}

function appendLog(dataDir, taskId, event) {
  const fp = logFile(dataDir, taskId);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const entry = { ts: new Date().toISOString(), ...event };
  fs.appendFileSync(fp, JSON.stringify(entry) + '\n', 'utf8');
}

function readLogs(dataDir, taskId, { tail = 200 } = {}) {
  const fp = logFile(dataDir, taskId);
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
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

function clearFinishedTasks(dataDir, { includeUncleaned = false } = {}) {
  const tasks = readAllTasks(dataDir);
  let removed = 0;
  let remaining = 0;
  let skippedUncleaned = 0;
  const keptSessions = new Set();
  const deletedCandidates = [];

  for (const t of tasks) {
    const stillActive = t && isActiveStatus(t.status) && (!t.pid || isPidAlive(t.pid));
    if (stillActive) {
      remaining += 1;
      if (t.sessionId) keptSessions.add(t.sessionId);
    } else if (!includeUncleaned && t && t.worktree && t.worktree.enabled && !t.worktree.cleaned) {
      remaining += 1;
      skippedUncleaned += 1;
      if (t.sessionId) keptSessions.add(t.sessionId);
    } else {
      removed += 1;
      deletedCandidates.push(t);
      try { fs.rmSync(taskFile(dataDir, t.taskId), { force: true }); } catch {}
      try { fs.rmSync(logFile(dataDir, t.taskId), { force: true }); } catch {}
      clearCancelFlag(dataDir, t.taskId);
    }
  }

  for (const t of deletedCandidates) {
    if (t && t.sessionId && !keptSessions.has(t.sessionId)) {
      try { fs.rmSync(sessionFile(dataDir, t.sessionId), { force: true }); } catch {}
    }
  }
  return { removed, remaining, skippedUncleaned };
}

function markWorktreeCleanedForPath(dataDir, worktreePath, cleanedAt = new Date().toISOString()) {
  if (!worktreePath) return 0;
  const target = path.resolve(String(worktreePath));
  const norm = (p) => (process.platform === 'win32' ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
  const targetNorm = norm(target);
  const tasks = readAllTasks(dataDir);
  let updatedCount = 0;
  for (const t of tasks) {
    if (t && t.worktree && t.worktree.worktreePath && norm(t.worktree.worktreePath) === targetNorm) {
      const updatedWt = {
        ...t.worktree,
        cleaned: true,
        cleanedAt: t.worktree.cleanedAt || cleanedAt
      };
      upsertTask(dataDir, { taskId: t.taskId, worktree: updatedWt });
      updatedCount += 1;
    }
  }
  return updatedCount;
}

function saveSession(dataDir, sessionId, data) {
  if (!sessionId) throw new Error('saveSession requires sessionId');
  const fp = sessionFile(dataDir, sessionId);
  writeJsonAtomic(fp, data, { mode: 0o600 });
  return fp;
}

function loadSession(dataDir, sessionId) {
  if (!sessionId) return null;
  return readJsonSafe(sessionFile(dataDir, sessionId));
}

module.exports = {
  PLUGIN_ID,
  resolveAppDataDir,
  resolveLegacyDshDataDir,
  resolveDataDir,
  safeId,
  writeJsonAtomic,
  readJsonSafe,
  listTasks,
  getTask,
  findTaskBySessionId,
  upsertTask,
  appendLog,
  readLogs,
  clearFinishedTasks,
  markWorktreeCleanedForPath,
  saveSession,
  loadSession,
  setCancelFlag,
  hasCancelFlag,
  clearCancelFlag,
  isPidAlive
};
