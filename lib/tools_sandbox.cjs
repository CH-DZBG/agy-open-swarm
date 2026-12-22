'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache']);
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 24 * 1024;
const MAX_GREP_FILE_BYTES = 512 * 1024;

function isWithinRoot(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

function findNearestExistingAncestor(targetPath) {
  let cur = targetPath;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

function resolveSafePath(rootDir, targetPath = '.') {
  const rootResolved = path.resolve(String(rootDir || process.cwd()));
  let rootReal = rootResolved;
  try {
    rootReal = fs.realpathSync(rootResolved);
  } catch {}

  const raw = String(targetPath ?? '.').trim() || '.';
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootResolved, raw);

  if (!isWithinRoot(rootResolved, candidate)) {
    throw new Error(`路径越界：仅允许访问工作目录内文件 (${raw})`);
  }

  // Guard against dangling symlinks (fs.existsSync is false for dangling symlinks, lstatSync catches them)
  let probe = candidate;
  while (isWithinRoot(rootResolved, probe)) {
    let lst = null;
    try { lst = fs.lstatSync(probe); } catch {}
    if (lst && lst.isSymbolicLink()) {
      let target = '';
      try { target = fs.readlinkSync(probe); } catch {}
      const resolvedLink = path.resolve(path.dirname(probe), target);
      if (!isWithinRoot(rootResolved, resolvedLink) && !isWithinRoot(rootReal, resolvedLink)) {
        throw new Error(`路径越界（悬空符号链接逃逸）：仅允许访问工作目录内文件 (${raw})`);
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const ancestor = findNearestExistingAncestor(candidate);
  let ancestorReal = ancestor;
  try {
    ancestorReal = fs.realpathSync(ancestor);
  } catch {}
  if (!isWithinRoot(rootReal, ancestorReal)) {
    throw new Error(`路径越界（符号链接逃逸）：仅允许访问工作目录内文件 (${raw})`);
  }

  return candidate;
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/') || '.';
}

function assertWritablePath(cwd, targetPath) {
  const abs = resolveSafePath(cwd, targetPath);
  const relPosix = toPosixRel(path.resolve(String(cwd || process.cwd())), abs);
  if (/(^|\/)\.git(\/|$)/i.test(relPosix)) {
    throw new Error(`安全限制：禁止修改 .git 目录内容 (${relPosix})`);
  }
  return abs;
}

function globToRegExp(glob) {
  const normalized = String(glob || '*').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

function toolReadFile(args, cwd) {
  const abs = resolveSafePath(cwd, args?.path);
  if (!fs.existsSync(abs)) {
    throw new Error(`文件不存在: ${args?.path}`);
  }
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    throw new Error(`目标是一个目录，请使用 list_files: ${args?.path}`);
  }
  if (stat.size > 8 * 1024 * 1024) {
    return `[file too large: ${stat.size} bytes (>8MB limit), please inspect with grep_search or narrow target]`;
  }
  const raw = fs.readFileSync(abs);
  if (raw.includes(0)) {
    return `[binary file: ${stat.size} bytes]`;
  }
  const text = raw.toString('utf8');
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.max(1, Number(args?.start_line) || 1);
  const reqEnd = Number(args?.end_line) ? Math.min(totalLines, Number(args.end_line)) : Math.min(totalLines, start + MAX_READ_LINES - 1);
  const clampedEnd = Math.min(reqEnd, start + MAX_READ_LINES - 1, totalLines);

  if (start > totalLines) {
    return `(file has ${totalLines} lines; requested start_line=${start} is past EOF)`;
  }

  const out = [];
  let bytes = 0;
  let lastShown = start - 1;
  for (let i = start; i <= clampedEnd; i++) {
    const lineStr = `${i}: ${lines[i - 1]}`;
    bytes += Buffer.byteLength(lineStr, 'utf8') + 1;
    if (bytes > MAX_READ_BYTES && out.length > 0) {
      break;
    }
    out.push(lineStr);
    lastShown = i;
  }

  const truncated = lastShown < totalLines ? ` (showing lines ${start}-${lastShown} of ${totalLines})` : ` (lines ${start}-${lastShown} of ${totalLines})`;
  return `${toPosixRel(cwd, abs)}${truncated}\n${out.join('\n')}`;
}

function toolWriteFile(args, cwd) {
  const relPath = String(args?.path || '').trim();
  if (!relPath) throw new Error('write_file 需要提供 path');
  if (args?.content === undefined || args?.content === null) {
    throw new Error('write_file 需要提供 content');
  }
  const abs = assertWritablePath(cwd, relPath);
  const content = String(args.content);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return JSON.stringify({
    ok: true,
    path: toPosixRel(cwd, abs),
    lines: content.split(/\r?\n/).length,
    bytes: Buffer.byteLength(content, 'utf8')
  });
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    idx = haystack.indexOf(needle, idx);
    if (idx === -1) break;
    count += 1;
    idx += needle.length;
  }
  return count;
}

function toolEditFile(args, cwd) {
  const relPath = String(args?.path || '').trim();
  if (!relPath) throw new Error('edit_file 需要提供 path');
  const oldText = args?.old_text !== undefined ? String(args.old_text) : '';
  const newText = args?.new_text !== undefined ? String(args.new_text) : '';
  const replaceAll = Boolean(args?.replace_all);
  if (!oldText) throw new Error('edit_file 需要非空的 old_text');

  const abs = assertWritablePath(cwd, relPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`文件不存在: ${relPath}`);
  }
  const orig = fs.readFileSync(abs, 'utf8');
  let count = countOccurrences(orig, oldText);
  let updated = orig;

  if (count > 0) {
    if (count > 1 && !replaceAll) {
      throw new Error(`old_text 在文件中匹配了 ${count} 处，请提供更多上下文或设 replace_all: true`);
    }
    updated = replaceAll ? orig.split(oldText).join(newText) : orig.replace(oldText, () => newText);
  } else {
    const hasCrlf = orig.includes('\r\n');
    const normOrig = orig.replace(/\r\n/g, '\n');
    const normOld = oldText.replace(/\r\n/g, '\n');
    const normNew = newText.replace(/\r\n/g, '\n');
    count = countOccurrences(normOrig, normOld);
    if (count === 0) {
      throw new Error(`未在 ${relPath} 中找到匹配的 old_text，请先 read_file 核对精确文本`);
    }
    if (count > 1 && !replaceAll) {
      throw new Error(`old_text 在文件中匹配了 ${count} 处，请提供更多上下文或设 replace_all: true`);
    }
    const normUpdated = replaceAll ? normOrig.split(normOld).join(normNew) : normOrig.replace(normOld, () => normNew);
    updated = hasCrlf ? normUpdated.replace(/\n/g, '\r\n') : normUpdated;
  }

  fs.writeFileSync(abs, updated, 'utf8');
  return JSON.stringify({
    ok: true,
    path: toPosixRel(cwd, abs),
    replacements: replaceAll ? count : 1
  });
}

function toolDeleteFile(args, cwd) {
  const relPath = String(args?.path || '').trim();
  if (!relPath) throw new Error('delete_file 需要提供 path');
  const abs = assertWritablePath(cwd, relPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`文件不存在: ${relPath}`);
  }
  const stat = fs.lstatSync(abs);
  if (stat.isDirectory()) {
    throw new Error(`拒绝删除目录，仅允许删除单个文件: ${relPath}`);
  }
  fs.unlinkSync(abs);
  return JSON.stringify({
    ok: true,
    path: toPosixRel(cwd, abs),
    deleted: true
  });
}

function walkFiles(startDir, rootDir, out, maxFiles) {
  if (out.length >= maxFiles) return;
  let entries;
  try {
    entries = fs.readdirSync(startDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    if (IGNORE_DIRS.has(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const abs = path.join(startDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(abs, rootDir, out, maxFiles);
    } else if (entry.isFile()) {
      out.push(toPosixRel(rootDir, abs));
    }
  }
}

function toolListFiles(args, cwd) {
  const absStart = resolveSafePath(cwd, args?.path || '.');
  if (!fs.existsSync(absStart)) {
    throw new Error(`目录不存在: ${args?.path || '.'}`);
  }
  const maxResults = Math.min(500, Math.max(1, Number(args?.max_results) || 200));
  const rawAll = [];
  walkFiles(absStart, cwd, rawAll, 3000);

  const pattern = typeof args?.pattern === 'string' ? args.pattern.trim() : '';
  let filtered = rawAll;
  if (pattern && pattern !== '*' && pattern !== '**/*') {
    const re = globToRegExp(pattern);
    filtered = rawAll.filter((rel) => re.test(rel) || re.test(path.posix.basename(rel)));
  }

  const sliced = filtered.slice(0, maxResults);
  if (!sliced.length) return '(no matching files)';
  const suffix = filtered.length > maxResults ? `\n... (${filtered.length - maxResults} more files omitted)` : '';
  return sliced.join('\n') + suffix;
}

function toolGrepSearch(args, cwd) {
  const query = String(args?.query || '');
  if (!query) throw new Error('grep_search 需要非空 query');
  const absStart = resolveSafePath(cwd, args?.path || '.');
  if (!fs.existsSync(absStart)) {
    throw new Error(`路径不存在: ${args?.path || '.'}`);
  }
  const isRegex = Boolean(args?.is_regex);
  const maxResults = Math.min(200, Math.max(1, Number(args?.max_results) || 80));

  let matcher;
  if (isRegex) {
    if (query.length > 200) {
      throw new Error('正则表达式过长（超过 200 字符），请简化表达式');
    }
    matcher = new RegExp(query);
  }

  const files = [];
  const st = fs.statSync(absStart);
  if (st.isFile()) {
    files.push(toPosixRel(cwd, absStart));
  } else {
    walkFiles(absStart, cwd, files, 2000);
  }

  const matches = [];
  const deadlineMs = Date.now() + 2000;
  let timedOut = false;
  for (const rel of files) {
    if (matches.length >= maxResults) break;
    if (Date.now() > deadlineMs) {
      timedOut = true;
      break;
    }
    const abs = path.join(cwd, rel);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) continue;
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const hit = isRegex ? matcher.test(line) : line.includes(query);
      if (hit) {
        matches.push(`${rel}:${idx + 1}: ${line.slice(0, 300)}`);
        if (matches.length >= maxResults) break;
      }
      if ((idx & 127) === 127 && Date.now() > deadlineMs) {
        timedOut = true;
        break;
      }
    }
    if (timedOut) break;
  }

  if (timedOut) {
    matches.push('... (grep_search 已达 2s 时间上限，请缩小 path 或关键词)');
  }
  return matches.length ? matches.join('\n') : '(no matches)';
}

function toolRunShell(args, cwd, signal) {
  const cmd = String(args?.command || '').trim();
  if (!cmd) throw new Error('run_shell 需要非空 command');
  const timeoutSec = Math.min(120, Math.max(1, Number(args?.timeout_sec) || 30));

  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const exe = isWin ? 'powershell.exe' : 'sh';
    const exeArgs = isWin ? ['-NoProfile', '-NonInteractive', '-Command', cmd] : ['-c', cmd];

    const child = spawn(exe, exeArgs, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (code, extraErr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const out = {
        exitCode: code,
        stdout: stdout.slice(-8000),
        stderr: (extraErr ? `${stderr}\n${extraErr}` : stderr).trim().slice(-8000)
      };
      resolve(JSON.stringify(out));
    };

    const killChild = () => {
      try {
        if (isWin && child.pid) {
          spawn('taskkill.exe', ['/F', '/PID', String(child.pid), '/T'], {
            windowsHide: true,
            stdio: 'ignore',
            detached: true
          }).unref();
        } else {
          child.kill('SIGTERM');
        }
      } catch {}
    };

    const timer = setTimeout(() => {
      killChild();
      finish(-1, `命令执行超时 (${timeoutSec}s)`);
    }, timeoutSec * 1000);

    const onAbort = () => {
      killChild();
      finish(-1, '任务已取消');
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      if (stdout.length > 16000) stdout = stdout.slice(-16000);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
    });
    child.on('error', (err) => finish(-1, err.message));
    child.on('close', (code, sig) => finish(code === null ? -1 : code, sig ? `进程被信号终止: ${sig}` : ''));
  });
}

function getToolDefinitions({ allowShell = false, readOnly = false, extraTools = [] } = {}) {
  const defs = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a text file inside the workspace with 1-based line numbers.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside workspace' },
            start_line: { type: 'number', description: 'Optional 1-based start line (default 1)' },
            end_line: { type: 'number', description: 'Optional inclusive end line' }
          },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List files inside the workspace, optionally filtered by a glob pattern (e.g. "**/*.js").',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional directory relative to workspace (default ".")' },
            pattern: { type: 'string', description: 'Optional glob pattern such as "*.js" or "src/**"' },
            max_results: { type: 'number', description: 'Maximum files to return (default 200)' }
          }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'grep_search',
        description: 'Search text or regex patterns across workspace files.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search string or regular expression' },
            path: { type: 'string', description: 'Optional relative file or directory (default ".")' },
            is_regex: { type: 'boolean', description: 'Treat query as RegExp (default false)' },
            max_results: { type: 'number', description: 'Max matching lines to return (default 80)' }
          },
          required: ['query']
        }
      }
    }
  ];

  if (!readOnly) {
    defs.push(
      {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Create or completely overwrite a file inside the workspace.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path inside workspace' },
              content: { type: 'string', description: 'Complete UTF-8 file content' }
            },
            required: ['path', 'content']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'edit_file',
          description: 'Replace an exact text snippet inside an existing workspace file.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path inside workspace' },
              old_text: { type: 'string', description: 'Exact existing snippet to replace' },
              new_text: { type: 'string', description: 'Replacement snippet' },
              replace_all: { type: 'boolean', description: 'Replace all matches instead of requiring uniqueness' }
            },
            required: ['path', 'old_text', 'new_text']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'delete_file',
          description: 'Delete a single file inside the workspace (directories and .git files are forbidden).',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path inside workspace' }
            },
            required: ['path']
          }
        }
      }
    );
  }

  if (allowShell) {
    defs.push({
      type: 'function',
      function: {
        name: 'run_shell',
        description: 'Run a shell command in the workspace directory and capture stdout/stderr.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Command string to execute' },
            timeout_sec: { type: 'number', description: 'Timeout in seconds (default 30, max 120)' }
          },
          required: ['command']
        }
      }
    });
  }

  if (Array.isArray(extraTools) && extraTools.length > 0) {
    defs.push(...extraTools);
  }

  return defs;
}

function summarizeToolTarget(name, args) {
  if (!args || typeof args !== 'object') return '';
  const val = args.path || args.member || args.pattern || args.query || args.command || args.text || '';
  return val ? String(val).slice(0, 140) : '';
}

async function executeTool(name, args, { cwd, allowShell = false, readOnly = false, signal, extraToolHandler } = {}) {
  try {
    if (typeof extraToolHandler === 'function') {
      const handled = await extraToolHandler(name, args);
      if (handled !== undefined) return handled;
    }
    switch (name) {
      case 'read_file':
        return toolReadFile(args, cwd);
      case 'write_file':
        if (readOnly) return 'Error: 当前角色为只读模式（如 verifier），禁止修改或写入文件。请通过消息板通知 author 修改。';
        return toolWriteFile(args, cwd);
      case 'edit_file':
        if (readOnly) return 'Error: 当前角色为只读模式（如 verifier），禁止修改文件。请通过消息板通知 author 修改。';
        return toolEditFile(args, cwd);
      case 'delete_file':
        if (readOnly) return 'Error: 当前角色为只读模式（如 verifier），禁止删除文件。';
        return toolDeleteFile(args, cwd);
      case 'list_files':
        return toolListFiles(args, cwd);
      case 'grep_search':
        return toolGrepSearch(args, cwd);
      case 'run_shell':
        if (readOnly) return 'Error: 当前角色为只读模式（如 verifier），禁止执行终端命令。';
        if (!allowShell) return 'Error: allowShell 未启用，当前禁止执行终端命令。请直接完成文件任务并在回复中给出验收命令。';
        return await toolRunShell(args, cwd, signal);
      default:
        return `Error: 未知工具 ${name}`;
    }
  } catch (err) {
    return `Error: ${err?.message || String(err)}`;
  }
}

module.exports = {
  resolveSafePath,
  toPosixRel,
  getToolDefinitions,
  summarizeToolTarget,
  executeTool
};
