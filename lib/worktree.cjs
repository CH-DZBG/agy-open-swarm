'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');

const MAX_DIGEST_BYTES = 5 * 1024 * 1024;
const MAX_PATCH_CHARS = 32 * 1024;

function execGit(args, cwd) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', timeout: 10000, windowsHide: true },
      (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || '') });
      }
    );
  });
}

function parsePorcelain(raw) {
  const map = new Map();
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2);
    let file = line.slice(3).trim();
    if (file.includes(' -> ')) {
      file = file.split(' -> ').pop().trim();
    }
    if (file.startsWith('"') && file.endsWith('"')) {
      file = file.slice(1, -1);
    }
    if (file) map.set(file, status);
  }
  return map;
}

function fileDigest(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return `DIR:${st.size}`;
    if (st.size > MAX_DIGEST_BYTES) return `BIG:${st.size}:${st.mtimeMs}`;
    const buf = fs.readFileSync(absPath);
    return crypto.createHash('sha1').update(buf).digest('hex');
  } catch {
    return 'MISSING';
  }
}

async function captureGitSnapshot(cwd) {
  const top = await execGit(['rev-parse', '--is-inside-work-tree'], cwd);
  if (!top.ok || top.stdout.trim() !== 'true') {
    return { isGitRepo: false, files: new Map() };
  }
  const st = await execGit(['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'], cwd);
  const rawMap = st.ok ? parsePorcelain(st.stdout) : new Map();
  const files = new Map();
  for (const [file, status] of rawMap.entries()) {
    files.set(file, { status, digest: fileDigest(path.join(cwd, file)) });
  }
  return { isGitRepo: true, files };
}

async function computeGitDelta(cwd, beforeSnap) {
  if (!beforeSnap || !beforeSnap.isGitRepo) {
    return { isGitRepo: false, changedFiles: [], diffStat: '' };
  }
  const st = await execGit(['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'], cwd);
  const afterFiles = st.ok ? parsePorcelain(st.stdout) : new Map();

  const changedTracked = [];
  const changedUntracked = [];
  const changedFiles = [];

  for (const [file, status] of afterFiles.entries()) {
    const prev = beforeSnap.files.get(file);
    const curDigest = fileDigest(path.join(cwd, file));
    if (!prev || prev.status !== status || prev.digest !== curDigest) {
      changedFiles.push(file);
      if (status === '??') changedUntracked.push(file);
      else changedTracked.push(file);
    }
  }

  let trackedStat = '';
  if (changedTracked.length > 0) {
    const diffRes = await execGit(['-c', 'core.quotepath=false', 'diff', 'HEAD', '--stat', '--', ...changedTracked.slice(0, 60)], cwd);
    trackedStat = diffRes.ok ? diffRes.stdout.trim() : '';
  }
  const untrackedLines = changedUntracked.map((f) => `?? ${f}`);
  const statParts = [trackedStat, untrackedLines.join('\n')].filter(Boolean);

  return {
    isGitRepo: true,
    changedFiles: [...new Set(changedFiles)].slice(0, 60),
    diffStat: statParts.join('\n')
  };
}

function sameDir(a, b) {
  if (!a || !b) return false;
  const pa = path.resolve(String(a));
  const pb = path.resolve(String(b));
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function createWorktree(cwd, dataDir, id, branchPrefix = 'osw-wt') {
  const gitOpts = { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true };
  let repoRoot;
  try {
    repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], gitOpts).trim();
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], gitOpts);
  } catch {
    throw new Error('worktree 模式需要目标目录位于已有至少一次提交的 Git 仓库内');
  }

  const normalizedRoot = path.resolve(repoRoot);
  let dirtyMainWarning = '';
  try {
    const mainStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: normalizedRoot,
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true
    }).trim();
    if (mainStatus) {
      dirtyMainWarning = '主工作区存在未提交改动，worktree 基于 HEAD 创建，不包含这些改动';
    }
  } catch {}

  const safeFolder = String(id).replace(/[^a-zA-Z0-9._-]/g, '_');
  let relSubdir = '';
  try {
    relSubdir = execFileSync('git', ['rev-parse', '--show-prefix'], gitOpts).trim().replace(/\/+$/, '');
  } catch {
    relSubdir = path.relative(normalizedRoot, path.resolve(cwd));
  }
  if (relSubdir.startsWith('..') || path.isAbsolute(relSubdir)) {
    relSubdir = '';
  }
  const worktreePath = path.join(dataDir, 'worktrees', safeFolder);
  const branch = `${branchPrefix}/${safeFolder}`;
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  execFileSync(
    'git',
    ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'],
    { cwd: normalizedRoot, encoding: 'utf8', timeout: 20000, windowsHide: true }
  );

  const execCwd = relSubdir && relSubdir !== '.' ? path.join(worktreePath, relSubdir) : worktreePath;
  const info = {
    enabled: true,
    repoRoot: normalizedRoot,
    worktreePath,
    branch,
    execCwd,
    cleaned: false
  };
  if (dirtyMainWarning) info.dirtyMainWarning = dirtyMainWarning;
  return info;
}

function diffWorktreeInfo(wt) {
  if (!wt || !wt.enabled || !wt.worktreePath) {
    return { ok: false, error: '未使用 worktree 隔离' };
  }
  if (wt.cleaned || !fs.existsSync(wt.worktreePath)) {
    return { ok: false, error: 'worktree 已被清理或目录不存在' };
  }

  const gitOpts = { cwd: wt.worktreePath, encoding: 'utf8', timeout: 15000, windowsHide: true };
  const porcelain = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'], gitOpts);
  const filesMap = parsePorcelain(porcelain);
  const changedFiles = [...filesMap.keys()];
  const trackedStat = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--stat'], gitOpts).trim();
  const untrackedFiles = [...filesMap.entries()].filter(([, s]) => s === '??').map(([f]) => f);
  const diffStat = [trackedStat, untrackedFiles.map((f) => `?? ${f}`).join('\n')].filter(Boolean).join('\n');

  const patchParts = [];
  const trackedDiff = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD'], gitOpts);
  if (trackedDiff.trim()) patchParts.push(trackedDiff.trimEnd());

  for (const rel of untrackedFiles) {
    const abs = path.join(wt.worktreePath, rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      if (st.size > 128 * 1024) {
        patchParts.push(`--- /dev/null\n+++ b/${rel}\n@@ (file too large: ${st.size} bytes) @@`);
        continue;
      }
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) {
        patchParts.push(`--- /dev/null\n+++ b/${rel}\n@@ (binary file: ${st.size} bytes) @@`);
        continue;
      }
      const lines = buf.toString('utf8').split(/\r?\n/);
      const body = lines.map((l) => `+${l}`).join('\n');
      patchParts.push(`--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${body}`);
    } catch {}
  }

  let patch = patchParts.join('\n\n');
  let truncated = false;
  if (patch.length > MAX_PATCH_CHARS) {
    patch = patch.slice(0, MAX_PATCH_CHARS) + '\n\n... (diff truncated at 32KB)';
    truncated = true;
  }

  return {
    ok: true,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    changedFiles,
    diffStat,
    patch,
    truncated
  };
}

function cleanupWorktreeInfo(wt, { deleteBranch = true } = {}) {
  if (!wt || !wt.worktreePath) {
    return { ok: false, error: '未使用 worktree 隔离' };
  }
  const repoRoot = wt.repoRoot;
  let removed = false;
  try {
    execFileSync(
      'git',
      ['worktree', 'remove', '--force', wt.worktreePath],
      { cwd: repoRoot, encoding: 'utf8', timeout: 15000, windowsHide: true }
    );
    removed = true;
  } catch {
    try {
      fs.rmSync(wt.worktreePath, { recursive: true, force: true });
      removed = true;
    } catch {}
    try {
      execFileSync('git', ['worktree', 'prune'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true
      });
    } catch {}
  }

  let branchDeleted = false;
  if (deleteBranch && wt.branch && repoRoot) {
    try {
      execFileSync('git', ['branch', '-D', wt.branch], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true
      });
      branchDeleted = true;
    } catch {}
  }

  return {
    ok: removed || !fs.existsSync(wt.worktreePath),
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    branchDeleted
  };
}

function applyWorktreeInfo(wt, { commitMessage = 'chore(agy-open-swarm): apply changes', cleanup = false } = {}) {
  if (!wt || !wt.enabled || !wt.worktreePath) {
    return { ok: false, error: '未使用 worktree 隔离' };
  }
  if (wt.cleaned || !fs.existsSync(wt.worktreePath)) {
    return { ok: false, error: 'worktree 已被清理或目录不存在' };
  }

  const repoRoot = wt.repoRoot;
  const wtGitOpts = { cwd: wt.worktreePath, encoding: 'utf8', timeout: 15000, windowsHide: true };
  const mainGitOpts = { cwd: repoRoot, encoding: 'utf8', timeout: 15000, windowsHide: true };

  const mainDirty = execFileSync('git', ['status', '--porcelain'], mainGitOpts).trim();
  if (mainDirty) {
    return { ok: false, error: '主工作区存在未提交改动，请先提交或暂存后再合并 worktree' };
  }

  const wtDirty = execFileSync('git', ['status', '--porcelain', '-uall'], wtGitOpts).trim();
  let committed = false;
  if (wtDirty) {
    execFileSync('git', ['add', '-A'], wtGitOpts);
    const msg = String(commitMessage || 'chore(agy-open-swarm): apply changes').trim();
    execFileSync(
      'git',
      ['-c', 'user.name=agy-open-swarm', '-c', 'user.email=agy-open-swarm@local', 'commit', '-m', msg],
      wtGitOpts
    );
    committed = true;
  }

  try {
    execFileSync('git', ['merge', '--no-edit', wt.branch], mainGitOpts);
  } catch (err) {
    let conflicts = '';
    try {
      conflicts = execFileSync('git', ['diff', '--name-only', '--diff-filter=U'], mainGitOpts).trim();
    } catch {}
    try {
      execFileSync('git', ['merge', '--abort'], mainGitOpts);
    } catch {}
    return {
      ok: false,
      error: '合并产生冲突，已自动回滚 merge，请手动处理',
      conflicts: conflicts ? conflicts.split(/\r?\n/).filter(Boolean) : [],
      detail: String(err?.stderr || err?.message || '').slice(0, 400)
    };
  }

  let cleanupResult = null;
  if (cleanup) {
    cleanupResult = cleanupWorktreeInfo(wt, { deleteBranch: true });
  }

  return {
    ok: true,
    branch: wt.branch,
    committed,
    merged: true,
    cleaned: Boolean(cleanupResult?.ok),
    cleanup: cleanupResult
  };
}

module.exports = {
  execGit,
  parsePorcelain,
  captureGitSnapshot,
  computeGitDelta,
  sameDir,
  createWorktree,
  diffWorktreeInfo,
  cleanupWorktreeInfo,
  applyWorktreeInfo
};
