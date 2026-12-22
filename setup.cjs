'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('./lib/config.cjs');
const store = require('./lib/store.cjs');

const PLUGIN_ID = 'agy-open-swarm';
const LEGACY_PLUGIN_ID = 'dsh-worker';
const SIDECAR_FOLDER = 'monitor';
const REPO_ROOT = __dirname;

const CONFIG_DIR = process.env.ANTIGRAVITY_CONFIG_DIR
  ? path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR)
  : path.join(os.homedir(), '.gemini', 'config');

const PLUGIN_DEST = path.join(CONFIG_DIR, 'plugins', PLUGIN_ID);
const LEGACY_PLUGIN_DEST = path.join(CONFIG_DIR, 'plugins', LEGACY_PLUGIN_ID);

function resolveNodeExecutable() {
  const execPath = process.execPath;
  if (execPath && /^node(\.exe)?$/i.test(path.basename(execPath)) && fs.existsSync(execPath)) {
    return execPath.replace(/\\/g, '/');
  }
  return 'node';
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function install({ removeLegacy = false } = {}) {
  fs.mkdirSync(PLUGIN_DEST, { recursive: true });
  for (const file of ['plugin.json', 'README.md', 'mcp_config.json']) {
    const src = path.join(REPO_ROOT, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(PLUGIN_DEST, file));
  }
  for (const dir of ['assets', 'lib', 'mcp', 'rules', path.join('sidecars', SIDECAR_FOLDER), path.join('skills', PLUGIN_ID)]) {
    const src = path.join(REPO_ROOT, dir);
    if (fs.existsSync(src)) copyDirRecursive(src, path.join(PLUGIN_DEST, dir));
  }

  const nodeExe = resolveNodeExecutable();

  const mcpPath = path.join(PLUGIN_DEST, 'mcp_config.json');
  const mcpCfg = readJsonSafe(mcpPath, { mcpServers: {} });
  if (mcpCfg.mcpServers && mcpCfg.mcpServers[PLUGIN_ID]) {
    mcpCfg.mcpServers[PLUGIN_ID].command = nodeExe;
    mcpCfg.mcpServers[PLUGIN_ID].args = [
      path.join(PLUGIN_DEST, 'mcp', 'server.cjs').replace(/\\/g, '/')
    ];
    writeJsonAtomic(mcpPath, mcpCfg);
  }

  const sidecarPath = path.join(PLUGIN_DEST, 'sidecars', SIDECAR_FOLDER, 'sidecar.json');
  const sidecarManifest = readJsonSafe(sidecarPath, {});
  sidecarManifest.command = nodeExe;
  writeJsonAtomic(sidecarPath, sidecarManifest);

  // Auto-migrate legacy dsh-worker config if new config doesn't exist yet
  const newDataDir = store.resolveDataDir();
  const newCfgFile = path.join(newDataDir, 'config.json');
  if (!fs.existsSync(newCfgFile)) {
    const mig = config.importLegacyDshConfig(newDataDir);
    if (mig.ok && mig.imported) {
      console.log(`[${PLUGIN_ID}] Migrated legacy dsh-worker config -> provider "${mig.providerId}"`);
    }
  }

  console.log(`[${PLUGIN_ID}] Installed to ${PLUGIN_DEST}`);

  if (removeLegacy) {
    removeLegacyDsh();
  }
}

function removeLegacyDsh() {
  if (!fs.existsSync(LEGACY_PLUGIN_DEST)) {
    console.log(`[${PLUGIN_ID}] Legacy plugin ${LEGACY_PLUGIN_DEST} not found (already removed).`);
    return;
  }
  try {
    fs.rmSync(LEGACY_PLUGIN_DEST, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
    console.log(`[${PLUGIN_ID}] Removed legacy plugin at ${LEGACY_PLUGIN_DEST}`);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
      console.warn(`[${PLUGIN_ID}] 无法直接删除旧插件目录（Antigravity 正运行其 Sidecar/MCP 进程占用文件锁）：${LEGACY_PLUGIN_DEST}`);
      console.warn(`[${PLUGIN_ID}] 请在 Antigravity Customizations 页面中点击卸载 dsh-worker，或关闭 Antigravity 后运行 node setup.cjs --remove-legacy-only。`);
      return;
    }
    throw err;
  }
}

function uninstall() {
  if (!fs.existsSync(PLUGIN_DEST)) {
    console.log(`[${PLUGIN_ID}] Plugin ${PLUGIN_DEST} not found.`);
    return;
  }
  try {
    fs.rmSync(PLUGIN_DEST, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
    console.log(`[${PLUGIN_ID}] Removed ${PLUGIN_DEST}`);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
      console.warn(`[${PLUGIN_ID}] 无法直接删除（进程正占用目录锁），请在 Antigravity Customizations 界面卸载或关闭后重试：${PLUGIN_DEST}`);
      return;
    }
    throw err;
  }
}

function check() {
  const mcpCfg = readJsonSafe(path.join(PLUGIN_DEST, 'mcp_config.json'), {});
  const sidecarCfg = readJsonSafe(path.join(PLUGIN_DEST, 'sidecars', SIDECAR_FOLDER, 'sidecar.json'), {});
  const required = [
    path.join(PLUGIN_DEST, 'plugin.json'),
    path.join(PLUGIN_DEST, 'mcp_config.json'),
    path.join(PLUGIN_DEST, 'assets', 'logo.svg'),
    path.join(PLUGIN_DEST, 'lib', 'config.cjs'),
    path.join(PLUGIN_DEST, 'lib', 'swarm_runner.cjs'),
    path.join(PLUGIN_DEST, 'mcp', 'server.cjs'),
    path.join(PLUGIN_DEST, 'sidecars', SIDECAR_FOLDER, 'server.cjs'),
    path.join(PLUGIN_DEST, 'sidecars', SIDECAR_FOLDER, 'pixel_sprites.js'),
    path.join(PLUGIN_DEST, 'sidecars', SIDECAR_FOLDER, 'gemini_chan_pack.json'),
    path.join(PLUGIN_DEST, 'sidecars', SIDECAR_FOLDER, 'ui.html'),
    path.join(PLUGIN_DEST, 'rules', 'AGENTS.md'),
    path.join(PLUGIN_DEST, 'skills', PLUGIN_ID, 'SKILL.md')
  ];
  const missing = required.filter((p) => !fs.existsSync(p));
  console.log(JSON.stringify({
    installed: missing.length === 0,
    pluginDest: PLUGIN_DEST,
    legacyDshInstalled: fs.existsSync(LEGACY_PLUGIN_DEST),
    missing,
    mcpCommand: mcpCfg.mcpServers?.[PLUGIN_ID]?.command || '',
    mcpArgs: mcpCfg.mcpServers?.[PLUGIN_ID]?.args || [],
    sidecarCommand: sidecarCfg.command || ''
  }, null, 2));
  if (missing.length > 0) process.exitCode = 1;
}

const rawArgs = process.argv.slice(2);
const KNOWN_FLAGS = new Set(['--uninstall', '--check', '--remove-legacy-only', '--remove-legacy-dsh']);
const unknown = rawArgs.filter((a) => !KNOWN_FLAGS.has(a));
if (unknown.length > 0) {
  console.error(`[${PLUGIN_ID}] 未知参数: ${unknown.join(', ')}。支持的参数: ${[...KNOWN_FLAGS].join(', ')}`);
  process.exit(2);
}
const args = new Set(rawArgs);
if (args.has('--uninstall')) {
  uninstall();
} else if (args.has('--check')) {
  check();
} else if (args.has('--remove-legacy-only')) {
  removeLegacyDsh();
} else {
  install({ removeLegacy: args.has('--remove-legacy-dsh') });
}
