'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('./store.cjs');

const DEFAULT_EFFORT = 'low';
const DEFAULT_LANGUAGE = 'zh';
const DEFAULT_MAX_STEPS = 25;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_SPRITE_THEME = 'mixed'; // 'mixed' | 'bees' | 'mascots'
const DEFAULT_MASCOT_MODE = 'float'; // 'float' | 'bg' | 'off'
const DEFAULT_MASCOT_STYLE = 'pixel'; // 'pixel' | 'crt'
const VALID_EFFORTS = ['low', 'medium', 'high', 'max'];
const VALID_LANGUAGES = ['zh', 'en', 'auto'];
const VALID_SPRITE_THEMES = ['mixed', 'bees', 'mascots'];
const VALID_MASCOT_MODES = ['float', 'bg', 'off'];
const VALID_MASCOT_STYLES = ['pixel', 'crt'];

function normalizeMascotMode(val) {
  if (val === 'off' || val === false) return 'off';
  if (val === 'bg' || val === 'corner' || val === 'fullbg' || val === 'watermark') return 'bg';
  if (val === 'float' || val === 'on' || val === true || val === 'widget') return 'float';
  return DEFAULT_MASCOT_MODE;
}
const VALID_PROTOCOLS = ['openai-chat'];
const USER_AGENT = 'agy-open-swarm/1.0';

const DEFAULT_SWARM_LIMITS = {
  maxTotalTurns: 24,
  maxMemberTurns: 6,
  pingPongThreshold: 3,
  defaultWorktree: true
};

const PROVIDER_PRESETS = [
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    protocol: 'openai-chat',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    defaultModel: 'deepseek-v4.1-flash',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', family: 'deepseek' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', family: 'deepseek' },
      { id: 'gpt-6-luna', name: 'GPT 6 Luna', family: 'gpt' },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', family: 'claude' },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon', family: 'gemini' },
      { id: 'glm-5.4', name: 'GLM-5.4', family: 'bee' },
      { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', family: 'bee' },
      { id: 'qwen4-max', name: 'Qwen4 Max', family: 'bee' }
    ]
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    protocol: 'openai-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', family: 'deepseek' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', family: 'deepseek' }
    ]
  },
  {
    id: 'openai',
    name: 'OpenAI 官方',
    protocol: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    models: [
      { id: 'gpt-4.1', name: 'GPT-4.1', family: 'gpt' },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', family: 'gpt' },
      { id: 'o4-mini', name: 'o4-mini', family: 'gpt' }
    ]
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai-chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-chat',
    models: [
      { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', family: 'deepseek' },
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', family: 'claude' },
      { id: 'openai/gpt-4.1', name: 'GPT-4.1', family: 'gpt' },
      { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', family: 'gemini' }
    ]
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow 硅基流动',
    protocol: 'openai-chat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek-V3', family: 'deepseek' },
      { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek-R1', family: 'deepseek' }
    ]
  },
  {
    id: 'gemini-openai',
    name: 'Google Gemini (OpenAI 兼容)',
    protocol: 'openai-chat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-pro',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', family: 'gemini' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', family: 'gemini' }
    ]
  },
  {
    id: 'ollama',
    name: 'Ollama 本地',
    protocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    models: [
      { id: 'qwen2.5-coder:14b', name: 'Qwen2.5 Coder 14B', family: 'bee' },
      { id: 'deepseek-r1:14b', name: 'DeepSeek-R1 14B', family: 'deepseek' }
    ]
  }
];

function detectModelFamily(modelId = '', providerId = '') {
  const s = `${String(modelId || '')} ${String(providerId || '')}`.toLowerCase();
  if (/deepseek|\bds[-_./]/.test(s)) return 'deepseek';
  if (/claude|anthropic|sonnet|opus|haiku/.test(s)) return 'claude';
  if (/gemini|gemma|google\/gemini|\bneon\b|\bcarbon\b|\bhydrogen\b|\bhelium\b|\bargon\b/.test(s)) return 'gemini';
  if (/\bgpt\b|gpt-|chatgpt|codex|\bo1\b|\bo3\b|\bo4\b|o1-|o3-|o4-|openai/.test(s)) return 'gpt';
  return 'bee';
}

function isOpenCodeGoUrl(baseUrl) {
  return /^https:\/\/opencode\.ai\/inference\/go\b/i.test(String(baseUrl || ''));
}

function isLocalUrl(baseUrl) {
  try {
    const u = new URL(String(baseUrl || ''));
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
}

function resolveChatUrl(baseUrl) {
  const clean = String(baseUrl || PROVIDER_PRESETS[0].baseUrl).trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

function resolveModelsUrl(baseUrl) {
  if (isOpenCodeGoUrl(baseUrl)) {
    return 'https://opencode.ai/inference/go/v1/models';
  }
  const clean = String(baseUrl || PROVIDER_PRESETS[0].baseUrl).trim().replace(/\/+$/, '');
  if (/\/models$/i.test(clean)) return clean;
  return `${clean}/models`;
}

function normalizeUrl(raw) {
  const candidate = String(raw || '').trim().replace(/\/+$/, '');
  if (!candidate) throw new Error('Base URL 不能为空');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Base URL 格式无效: ${candidate}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL 仅支持 http:// 或 https:// 协议');
  }
  return candidate;
}

function sanitizeProviderId(raw, fallback = 'custom') {
  const id = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return id || fallback;
}

function normalizeModelEntry(entry, providerId = '') {
  if (typeof entry === 'string') {
    const id = entry.trim();
    if (!id) return null;
    return { id, name: id, family: detectModelFamily(id, providerId), reasoning: false };
  }
  if (!entry || typeof entry !== 'object') return null;
  const id = String(entry.id || '').trim();
  if (!id) return null;
  const family = ['deepseek', 'gpt', 'claude', 'gemini', 'bee'].includes(entry.family)
    ? entry.family
    : detectModelFamily(id, providerId);
  return {
    id,
    name: String(entry.name || id).trim() || id,
    family,
    reasoning: Boolean(entry.reasoning)
  };
}

function normalizeProvider(raw, existing = null) {
  if (!raw || typeof raw !== 'object') throw new Error('Provider 配置无效');
  const id = sanitizeProviderId(raw.id || existing?.id || raw.name, `provider-${Date.now().toString(36)}`);
  const name = String(raw.name || existing?.name || id).trim() || id;
  const protocol = VALID_PROTOCOLS.includes(raw.protocol) ? raw.protocol : (existing?.protocol || 'openai-chat');
  const baseUrl = raw.baseUrl !== undefined ? normalizeUrl(raw.baseUrl) : (existing?.baseUrl || PROVIDER_PRESETS[0].baseUrl);

  let apiKey = existing?.apiKey || '';
  if (typeof raw.apiKey === 'string') {
    const trimmed = raw.apiKey.trim();
    if (trimmed === '__CLEAR__') {
      apiKey = '';
    } else if (trimmed && !trimmed.includes('••••')) {
      apiKey = trimmed;
    }
  }

  let models = Array.isArray(existing?.models) ? existing.models.slice() : [];
  if (Array.isArray(raw.models)) {
    const dedup = new Map();
    for (const item of raw.models) {
      const m = normalizeModelEntry(item, id);
      if (m) dedup.set(m.id, m);
    }
    models = [...dedup.values()];
  }

  const defaultModel = String(
    raw.defaultModel || existing?.defaultModel || (models[0] && models[0].id) || ''
  ).trim();
  if (defaultModel && !models.some((m) => m.id === defaultModel)) {
    models.unshift(normalizeModelEntry({ id: defaultModel, name: defaultModel }, id));
  }

  return {
    id,
    name,
    protocol,
    baseUrl,
    apiKey,
    defaultModel,
    models,
    enabled: raw.enabled !== false
  };
}

function configPath(dataDir) {
  return path.join(store.resolveDataDir(dataDir), 'config.json');
}

function defaultConfig() {
  const oc = PROVIDER_PRESETS[0];
  return {
    version: 2,
    defaultProviderId: oc.id,
    defaultModel: oc.defaultModel,
    reasoningEffort: DEFAULT_EFFORT,
    lockReasoningEffort: false,
    language: DEFAULT_LANGUAGE,
    maxSteps: DEFAULT_MAX_STEPS,
    maxConcurrency: DEFAULT_MAX_CONCURRENCY,
    spriteTheme: DEFAULT_SPRITE_THEME,
    geminiMascotMode: DEFAULT_MASCOT_MODE,
    geminiMascotStyle: DEFAULT_MASCOT_STYLE,
    swarmDefaults: { ...DEFAULT_SWARM_LIMITS },
    providers: [
      {
        id: oc.id,
        name: oc.name,
        protocol: oc.protocol,
        baseUrl: oc.baseUrl,
        apiKey: '',
        defaultModel: oc.defaultModel,
        models: oc.models.map((m) => ({ ...m })),
        enabled: true
      }
    ]
  };
}

function readLegacyDshConfig() {
  try {
    const fp = path.join(store.resolveLegacyDshDataDir(), 'config.json');
    if (!fs.existsSync(fp)) return null;
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function readDshCredentialsOpenCodeKey() {
  try {
    const fp = path.join(os.homedir(), '.dsh', '.credentials.yaml');
    if (!fs.existsSync(fp)) return '';
    const raw = fs.readFileSync(fp, 'utf8');
    const refsIdx = raw.search(/^\s*refs\s*:/m);
    const segment = refsIdx >= 0 ? raw.slice(refsIdx) : raw;
    const m = /^\s*OPENCODE_GO_API_KEY\s*:\s*(.+)$/m.exec(segment);
    if (!m) return '';
    let val = m[1].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    return val;
  } catch {
    return '';
  }
}

function readRelayOpenCodeKey() {
  try {
    const appData = store.resolveAppDataDir();
    const fp = path.join(appData, 'sidecar_data', 'gemini-relay', 'relay', 'data', 'config.json');
    if (!fs.existsSync(fp)) return '';
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (parsed && isOpenCodeGoUrl(parsed.baseUrl) && typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
      return parsed.apiKey.trim();
    }
    return '';
  } catch {
    return '';
  }
}

function loadConfig(dataDir) {
  const base = defaultConfig();
  try {
    const raw = fs.readFileSync(configPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const providers = Array.isArray(parsed.providers) && parsed.providers.length > 0
        ? parsed.providers.map((p) => {
            try { return normalizeProvider(p); } catch { return null; }
          }).filter(Boolean)
        : base.providers;

      const defaultProviderId = providers.some((p) => p.id === parsed.defaultProviderId)
        ? parsed.defaultProviderId
        : providers[0].id;
      const defProv = providers.find((p) => p.id === defaultProviderId) || providers[0];

      const merged = {
        version: 2,
        defaultProviderId,
        defaultModel: String(parsed.defaultModel || defProv.defaultModel || base.defaultModel).trim(),
        reasoningEffort: VALID_EFFORTS.includes(parsed.reasoningEffort) ? parsed.reasoningEffort : DEFAULT_EFFORT,
        lockReasoningEffort: Boolean(parsed.lockReasoningEffort),
        language: VALID_LANGUAGES.includes(parsed.language) ? parsed.language : DEFAULT_LANGUAGE,
        maxSteps: Number.isFinite(Number(parsed.maxSteps))
          ? Math.min(60, Math.max(1, Math.round(Number(parsed.maxSteps))))
          : DEFAULT_MAX_STEPS,
        maxConcurrency: parsed.maxConcurrency === '' || parsed.maxConcurrency === null || parsed.maxConcurrency === undefined
          ? DEFAULT_MAX_CONCURRENCY
          : (Number.isFinite(Number(parsed.maxConcurrency))
            ? Math.min(16, Math.max(0, Math.round(Number(parsed.maxConcurrency))))
            : DEFAULT_MAX_CONCURRENCY),
        spriteTheme: VALID_SPRITE_THEMES.includes(parsed.spriteTheme) ? parsed.spriteTheme : DEFAULT_SPRITE_THEME,
        geminiMascotMode: normalizeMascotMode(parsed.geminiMascotMode),
        geminiMascotStyle: VALID_MASCOT_STYLES.includes(parsed.geminiMascotStyle) ? parsed.geminiMascotStyle : DEFAULT_MASCOT_STYLE,
        swarmDefaults: {
          maxTotalTurns: clampInt(parsed.swarmDefaults?.maxTotalTurns, 4, 100, DEFAULT_SWARM_LIMITS.maxTotalTurns),
          maxMemberTurns: clampInt(parsed.swarmDefaults?.maxMemberTurns, 1, 30, DEFAULT_SWARM_LIMITS.maxMemberTurns),
          pingPongThreshold: clampInt(parsed.swarmDefaults?.pingPongThreshold, 2, 10, DEFAULT_SWARM_LIMITS.pingPongThreshold),
          defaultWorktree: parsed.swarmDefaults?.defaultWorktree !== false
        },
        providers
      };
      return merged;
    }
  } catch {}
  return base;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function writeConfigFile(dataDir, cfg) {
  const fp = configPath(dataDir);
  store.writeJsonAtomic(fp, cfg, { mode: 0o600 });
  return cfg;
}

function saveConfig(dataDir, patch = {}) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const cur = loadConfig(resolvedDir);
  const next = {
    ...cur,
    swarmDefaults: { ...cur.swarmDefaults },
    providers: cur.providers.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m })) }))
  };

  if (Array.isArray(patch.providers) && patch.providers.length > 0) {
    const existingMap = new Map(cur.providers.map((p) => [p.id, p]));
    const dedup = new Map();
    for (const rawProv of patch.providers) {
      const normalized = normalizeProvider(rawProv, existingMap.get(sanitizeProviderId(rawProv?.id, '')));
      dedup.set(normalized.id, normalized);
    }
    if (dedup.size > 0) {
      next.providers = [...dedup.values()];
    }
  }

  if (typeof patch.defaultProviderId === 'string' && next.providers.some((p) => p.id === patch.defaultProviderId)) {
    next.defaultProviderId = patch.defaultProviderId;
  } else if (!next.providers.some((p) => p.id === next.defaultProviderId)) {
    next.defaultProviderId = next.providers[0].id;
  }

  if (typeof patch.defaultModel === 'string' && patch.defaultModel.trim()) {
    next.defaultModel = patch.defaultModel.trim();
  }
  if (VALID_EFFORTS.includes(patch.reasoningEffort)) {
    next.reasoningEffort = patch.reasoningEffort;
  }
  if (typeof patch.lockReasoningEffort === 'boolean') {
    next.lockReasoningEffort = patch.lockReasoningEffort;
  }
  if (VALID_LANGUAGES.includes(patch.language)) {
    next.language = patch.language;
  }
  if (VALID_SPRITE_THEMES.includes(patch.spriteTheme)) {
    next.spriteTheme = patch.spriteTheme;
  }
  if (patch.geminiMascotMode !== undefined) {
    next.geminiMascotMode = normalizeMascotMode(patch.geminiMascotMode);
  }
  if (VALID_MASCOT_STYLES.includes(patch.geminiMascotStyle)) {
    next.geminiMascotStyle = patch.geminiMascotStyle;
  }
  if (patch.maxSteps !== undefined && patch.maxSteps !== null && patch.maxSteps !== '') {
    next.maxSteps = clampInt(patch.maxSteps, 1, 60, next.maxSteps);
  }
  if (patch.maxConcurrency !== undefined && patch.maxConcurrency !== null && patch.maxConcurrency !== '') {
    next.maxConcurrency = clampInt(patch.maxConcurrency, 0, 16, next.maxConcurrency);
  }
  if (patch.swarmDefaults && typeof patch.swarmDefaults === 'object') {
    next.swarmDefaults = {
      maxTotalTurns: clampInt(patch.swarmDefaults.maxTotalTurns, 4, 100, next.swarmDefaults.maxTotalTurns),
      maxMemberTurns: clampInt(patch.swarmDefaults.maxMemberTurns, 1, 30, next.swarmDefaults.maxMemberTurns),
      pingPongThreshold: clampInt(patch.swarmDefaults.pingPongThreshold, 2, 10, next.swarmDefaults.pingPongThreshold),
      defaultWorktree: patch.swarmDefaults.defaultWorktree !== undefined
        ? Boolean(patch.swarmDefaults.defaultWorktree)
        : next.swarmDefaults.defaultWorktree
    };
  }

  return writeConfigFile(resolvedDir, next);
}

function upsertProvider(dataDir, rawProvider) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const cur = loadConfig(resolvedDir);
  const existingIdx = cur.providers.findIndex((p) => p.id === sanitizeProviderId(rawProvider?.id, ''));
  const existing = existingIdx >= 0 ? cur.providers[existingIdx] : null;
  const normalized = normalizeProvider(rawProvider, existing);
  const providers = cur.providers.slice();
  if (existingIdx >= 0) {
    providers[existingIdx] = normalized;
  } else {
    providers.push(normalized);
  }
  const next = {
    ...cur,
    providers,
    defaultProviderId: rawProvider?.setAsDefault ? normalized.id : cur.defaultProviderId,
    defaultModel: rawProvider?.setAsDefault && normalized.defaultModel ? normalized.defaultModel : cur.defaultModel
  };
  writeConfigFile(resolvedDir, next);
  return { config: next, provider: normalized };
}

function deleteProvider(dataDir, providerId) {
  const resolvedDir = store.resolveDataDir(dataDir);
  const cur = loadConfig(resolvedDir);
  if (cur.providers.length <= 1) {
    throw new Error('至少需要保留一个 API Provider');
  }
  const nextProviders = cur.providers.filter((p) => p.id !== providerId);
  if (nextProviders.length === cur.providers.length) {
    throw new Error(`未找到 Provider: ${providerId}`);
  }
  const nextDefaultId = nextProviders.some((p) => p.id === cur.defaultProviderId)
    ? cur.defaultProviderId
    : nextProviders[0].id;
  const defProv = nextProviders.find((p) => p.id === nextDefaultId) || nextProviders[0];
  const next = {
    ...cur,
    providers: nextProviders,
    defaultProviderId: nextDefaultId,
    defaultModel: cur.defaultProviderId === providerId ? (defProv.defaultModel || cur.defaultModel) : cur.defaultModel
  };
  writeConfigFile(resolvedDir, next);
  return next;
}

function importLegacyDshConfig(dataDir) {
  const legacy = readLegacyDshConfig();
  if (!legacy) {
    return { ok: false, imported: false, reason: '未检测到旧版 dsh-worker 配置文件' };
  }
  const resolvedDir = store.resolveDataDir(dataDir);
  const baseUrl = typeof legacy.baseUrl === 'string' && legacy.baseUrl.trim()
    ? legacy.baseUrl.trim().replace(/\/+$/, '')
    : PROVIDER_PRESETS[0].baseUrl;
  const isOc = isOpenCodeGoUrl(baseUrl);
  const provId = isOc ? 'opencode-go' : 'migrated-dsh';
  const provName = isOc ? 'OpenCode Go' : '旧版 dsh-worker 导入';
  const { config: updated } = upsertProvider(resolvedDir, {
    id: provId,
    name: provName,
    protocol: 'openai-chat',
    baseUrl,
    apiKey: legacy.apiKey || '',
    defaultModel: legacy.model || PROVIDER_PRESETS[0].defaultModel,
    setAsDefault: true
  });
  const finalCfg = saveConfig(resolvedDir, {
    defaultProviderId: provId,
    defaultModel: legacy.model || updated.defaultModel,
    reasoningEffort: legacy.reasoningEffort,
    lockReasoningEffort: legacy.lockReasoningEffort,
    language: legacy.language,
    maxSteps: legacy.maxSteps,
    maxConcurrency: legacy.maxConcurrency
  });
  return { ok: true, imported: true, providerId: provId, config: finalCfg };
}

function maskKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '••••';
  return `${s.slice(0, 8)}••••${s.slice(-4)}`;
}

function resolveProviderAuth(dataDir, overrides = {}) {
  const cfg = loadConfig(dataDir);
  const requestedId = String(overrides.providerId || overrides.provider || '').trim();
  let prov = requestedId ? cfg.providers.find((p) => p.id === requestedId) : null;
  if (!prov && !overrides.baseUrl) {
    prov = cfg.providers.find((p) => p.id === cfg.defaultProviderId) || cfg.providers[0];
  }

  const baseUrl = (typeof overrides.baseUrl === 'string' && overrides.baseUrl.trim())
    ? overrides.baseUrl.trim().replace(/\/+$/, '')
    : (prov?.baseUrl || PROVIDER_PRESETS[0].baseUrl);
  const providerId = prov?.id || (requestedId || 'custom');
  const providerName = prov?.name || providerId;
  const protocol = prov?.protocol || 'openai-chat';
  const isOc = isOpenCodeGoUrl(baseUrl);
  const local = isLocalUrl(baseUrl);
  const model = String(overrides.model || (prov?.id === cfg.defaultProviderId ? cfg.defaultModel : prov?.defaultModel) || cfg.defaultModel || '').trim();

  const overrideKey = typeof overrides.apiKey === 'string' ? overrides.apiKey.trim() : '';
  if (overrideKey) {
    return { providerId, providerName, protocol, baseUrl, apiKey: overrideKey, keySource: 'override', isOpenCodeGo: isOc, isLocal: local, model };
  }
  if (prov && prov.apiKey && prov.apiKey.trim()) {
    return { providerId, providerName, protocol, baseUrl, apiKey: prov.apiKey.trim(), keySource: 'config', isOpenCodeGo: isOc, isLocal: local, model };
  }

  const envGlobal = process.env.AGY_OPEN_SWARM_API_KEY?.trim() || process.env.DSH_DIRECT_API_KEY?.trim();
  if (envGlobal && (!requestedId || requestedId === cfg.defaultProviderId)) {
    return { providerId, providerName, protocol, baseUrl, apiKey: envGlobal, keySource: 'env', isOpenCodeGo: isOc, isLocal: local, model };
  }
  if (providerId === 'openai' && process.env.OPENAI_API_KEY?.trim()) {
    return { providerId, providerName, protocol, baseUrl, apiKey: process.env.OPENAI_API_KEY.trim(), keySource: 'env:OPENAI_API_KEY', isOpenCodeGo: false, isLocal: local, model };
  }
  if (providerId === 'deepseek' && process.env.DEEPSEEK_API_KEY?.trim()) {
    return { providerId, providerName, protocol, baseUrl, apiKey: process.env.DEEPSEEK_API_KEY.trim(), keySource: 'env:DEEPSEEK_API_KEY', isOpenCodeGo: false, isLocal: local, model };
  }
  if (providerId === 'openrouter' && process.env.OPENROUTER_API_KEY?.trim()) {
    return { providerId, providerName, protocol, baseUrl, apiKey: process.env.OPENROUTER_API_KEY.trim(), keySource: 'env:OPENROUTER_API_KEY', isOpenCodeGo: false, isLocal: local, model };
  }

  if (isOc) {
    const envOc = process.env.OPENCODE_GO_API_KEY?.trim();
    if (envOc) return { providerId, providerName, protocol, baseUrl, apiKey: envOc, keySource: 'env:OPENCODE_GO_API_KEY', isOpenCodeGo: true, isLocal: false, model };
    const relayKey = readRelayOpenCodeKey();
    if (relayKey) return { providerId, providerName, protocol, baseUrl, apiKey: relayKey, keySource: 'gemini-relay', isOpenCodeGo: true, isLocal: false, model };
    const dshKey = readDshCredentialsOpenCodeKey();
    if (dshKey) return { providerId, providerName, protocol, baseUrl, apiKey: dshKey, keySource: 'dsh-credentials', isOpenCodeGo: true, isLocal: false, model };
  }

  // Fallback: check legacy dsh-worker config if same baseUrl
  const legacy = readLegacyDshConfig();
  if (legacy && legacy.apiKey && String(legacy.baseUrl || '').replace(/\/+$/, '') === baseUrl) {
    return { providerId, providerName, protocol, baseUrl, apiKey: String(legacy.apiKey).trim(), keySource: 'legacy-dsh-worker', isOpenCodeGo: isOc, isLocal: local, model };
  }

  return { providerId, providerName, protocol, baseUrl, apiKey: '', keySource: local ? 'local-no-key' : 'none', isOpenCodeGo: isOc, isLocal: local, model };
}

function publicConfig(dataDir) {
  const cfg = loadConfig(dataDir);
  const providers = cfg.providers.map((p) => {
    const auth = resolveProviderAuth(dataDir, { providerId: p.id });
    return {
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      hasApiKey: Boolean(auth.apiKey) || auth.isLocal,
      hasStoredApiKey: Boolean(p.apiKey),
      apiKeyMasked: maskKey(auth.apiKey),
      keySource: auth.keySource,
      isLocal: auth.isLocal,
      isOpenCodeGo: auth.isOpenCodeGo,
      defaultModel: p.defaultModel,
      models: p.models,
      enabled: p.enabled !== false
    };
  });
  return {
    version: cfg.version,
    defaultProviderId: cfg.defaultProviderId,
    defaultModel: cfg.defaultModel,
    reasoningEffort: cfg.reasoningEffort,
    lockReasoningEffort: cfg.lockReasoningEffort,
    language: cfg.language,
    maxSteps: cfg.maxSteps,
    maxConcurrency: cfg.maxConcurrency,
    spriteTheme: cfg.spriteTheme,
    geminiMascotMode: cfg.geminiMascotMode,
    geminiMascotStyle: cfg.geminiMascotStyle,
    swarmDefaults: cfg.swarmDefaults,
    providers,
    presets: PROVIDER_PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      defaultModel: p.defaultModel,
      models: p.models
    })),
    hasLegacyDshConfig: Boolean(readLegacyDshConfig())
  };
}

const modelsCache = new Map();

async function fetchProviderModels(dataDir, { providerId, baseUrl, apiKey, force = false, persist = true, fetchImpl = globalThis.fetch } = {}) {
  const auth = resolveProviderAuth(dataDir, { providerId, baseUrl, apiKey });
  const url = resolveModelsUrl(auth.baseUrl);
  const cacheKey = `${url}:${Boolean(auth.apiKey)}`;
  const cached = modelsCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < 5 * 60 * 1000 && cached.list.length) {
    return { ok: true, providerId: auth.providerId, models: cached.list, cached: true };
  }

  const headers = { 'User-Agent': USER_AGENT };
  if (auth.apiKey) headers.Authorization = `Bearer ${auth.apiKey}`;

  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      return { ok: false, providerId: auth.providerId, models: [], error: `HTTP ${res.status}` };
    }
    const json = await res.json();
    const raw = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
    const list = raw
      .filter((m) => {
        if (!m || !m.id) return false;
        if (m.type && m.type !== 'chat') return false;
        if (/embedding|rerank|whisper|tts-|dall-e|moderation|decision/i.test(m.id)) return false;
        return true;
      })
      .map((m) => ({
        id: m.id,
        name: m.name || m.id,
        family: detectModelFamily(m.id, auth.providerId),
        reasoning: Boolean(m.capabilities?.reasoning?.supported || /reasoner|r1|\bo[134]\b|thinking/i.test(m.id))
      }));

    list.sort((a, b) => a.name.localeCompare(b.name));
    if (list.length > 0) {
      modelsCache.set(cacheKey, { at: Date.now(), list });
      if (persist && providerId) {
        try {
          const cur = loadConfig(dataDir);
          const existing = cur.providers.find((p) => p.id === providerId);
          if (existing) {
            upsertProvider(dataDir, { ...existing, models: list });
          }
        } catch {}
      }
    }
    return { ok: true, providerId: auth.providerId, models: list };
  } catch (err) {
    return { ok: false, providerId: auth.providerId, models: [], error: err?.message || String(err) };
  }
}

async function testProviderConnection(dataDir, { providerId, baseUrl, apiKey, fetchImpl = globalThis.fetch } = {}) {
  const t0 = Date.now();
  const res = await fetchProviderModels(dataDir, { providerId, baseUrl, apiKey, force: true, persist: false, fetchImpl });
  return {
    ok: res.ok,
    providerId: res.providerId,
    latencyMs: Date.now() - t0,
    modelCount: Array.isArray(res.models) ? res.models.length : 0,
    error: res.error || ''
  };
}

module.exports = {
  DEFAULT_EFFORT,
  DEFAULT_LANGUAGE,
  DEFAULT_MAX_STEPS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_SPRITE_THEME,
  DEFAULT_MASCOT_MODE,
  DEFAULT_MASCOT_STYLE,
  DEFAULT_SWARM_LIMITS,
  VALID_EFFORTS,
  VALID_LANGUAGES,
  VALID_SPRITE_THEMES,
  VALID_MASCOT_MODES,
  VALID_MASCOT_STYLES,
  VALID_PROTOCOLS,
  USER_AGENT,
  PROVIDER_PRESETS,
  detectModelFamily,
  isOpenCodeGoUrl,
  isLocalUrl,
  resolveChatUrl,
  resolveModelsUrl,
  loadConfig,
  saveConfig,
  upsertProvider,
  deleteProvider,
  importLegacyDshConfig,
  maskKey,
  resolveProviderAuth,
  publicConfig,
  fetchProviderModels,
  testProviderConnection
};
