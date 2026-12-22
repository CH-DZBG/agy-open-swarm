'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const store = require('../../lib/store.cjs');
const config = require('../../lib/config.cjs');
const runner = require('../../lib/runner.cjs');
const swarmStore = require('../../lib/swarm_store.cjs');
const swarmRunner = require('../../lib/swarm_runner.cjs');

const BIND_HOST = '127.0.0.1';
const DEFAULT_PORT = 8098;

const PRELOAD_JS = `(function() {
  const params = new URLSearchParams(window.location.search);
  const boot = window.__SIDECAR_BOOT__ || {};
  const token = params.get('token') || boot.token || '';
  const conversationId = params.get('conversationId') || boot.conversationId || '';

  function applyTheme(vars) {
    if (!vars || typeof vars !== 'object') return;
    for (const [k, v] of Object.entries(vars)) {
      document.documentElement.style.setProperty(k, v);
    }
  }

  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'theme-change') {
      applyTheme(event.data.payload && event.data.payload.cssVariables);
    }
  });

  function secureFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (!headers.has('Content-Type') && options.body) {
      headers.set('Content-Type', 'application/json');
    }
    if (token) headers.set('X-Sidecar-Token', token);
    return fetch(url, { ...options, headers });
  }

  window.sidecar = { token, conversationId, fetch: secureFetch };
})();`;

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function rewriteUiHtml(html, token, conversationId) {
  const safeBootJson = JSON.stringify({
    token: token || '',
    conversationId: conversationId || ''
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const bootScript = `<script>window.__SIDECAR_BOOT__=${safeBootJson};</script>`;
  let out = html.includes('</head>')
    ? html.replace('</head>', `${bootScript}</head>`)
    : bootScript + html;

  if (!token && !conversationId) return out;
  const qp = [];
  if (token) qp.push(`token=${encodeURIComponent(token)}`);
  if (conversationId) qp.push(`conversationId=${encodeURIComponent(conversationId)}`);
  const qs = qp.join('&');

  return out.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (match, attr, quote, urlPath) => {
    if (urlPath.startsWith('//')) return match;
    const [base, ...hashParts] = urlPath.split('#');
    const hash = hashParts.length ? `#${hashParts.join('#')}` : '';
    const sep = base.includes('?') ? '&' : '?';
    return `${attr}=${quote}${base}${sep}${qs}${hash}${quote}`;
  });
}

function createMonitorServer(options = {}) {
  const dataDir = store.resolveDataDir(options.dataDir);
  const uiHtmlPath = options.uiHtmlPath || path.join(__dirname, 'ui.html');
  const spritesJsPath = path.join(__dirname, 'pixel_sprites.js');
  const mascotPackPath = path.join(__dirname, 'gemini_chan_pack.json');

  let mascotPackCache = null;
  const mascotDecodedFrames = new Map(); // id -> Buffer (raw RGBA)

  function loadMascotPack() {
    if (mascotPackCache) return mascotPackCache;
    try {
      mascotPackCache = JSON.parse(fs.readFileSync(mascotPackPath, 'utf8'));
      return mascotPackCache;
    } catch {
      return null;
    }
  }

  const envPort = parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '', 10);
  const port = options.port !== undefined
    ? options.port
    : (Number.isFinite(envPort) ? envPort : DEFAULT_PORT);

  const token = options.token !== undefined
    ? options.token
    : (
        process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
        process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
        process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ??
        ''
      );

  function validateToken(req, urlObj) {
    if (!token) return true;
    const headerTok = typeof req.headers['x-sidecar-token'] === 'string'
      ? req.headers['x-sidecar-token'].trim()
      : '';
    const queryTok = (urlObj.searchParams.get('token') || '').trim();
    return headerTok === token || queryTok === token;
  }

  function applyCorsHeaders(req, res) {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (!origin) return;
    const boundPort = server.address()?.port || port || DEFAULT_PORT;
    const allowed = new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`]);
    if (allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token');
    }
  }

  function buildStatePayload(selectedSwarmId = '') {
    const tasks = store.listTasks(dataDir, { limit: 40, reconcile: true });
    const cfg = config.loadConfig(dataDir);
    const taskSummary = {
      total: tasks.length,
      running: tasks.filter((t) => t.status === 'running').length,
      queued: tasks.filter((t) => t.status === 'queued').length,
      completed: tasks.filter((t) => t.status === 'completed').length,
      failed: tasks.filter((t) => t.status === 'failed' || t.status === 'interrupted').length,
      maxConcurrency: cfg.maxConcurrency,
      totalTokens: tasks.reduce((acc, t) => acc + (Number(t.usage?.totalTokens) || 0), 0)
    };

    const swarms = swarmStore.listSwarms(dataDir, { limit: 20 });
    const activeSwarm = (selectedSwarmId && swarms.find((s) => s.swarmId === selectedSwarmId)) || swarms[0] || null;
    const activeBoard = activeSwarm ? swarmStore.readBoard(dataDir, activeSwarm.swarmId, { sinceSeq: 0 }) : [];

    return {
      tasks,
      taskSummary,
      swarms: swarms.map((s) => ({
        swarmId: s.swarmId,
        title: s.title,
        goal: s.goal,
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: s.messageCount || 0,
        memberCount: Object.keys(s.members || {}).length,
        progress: s.progress || { done: 0, total: 0 },
        totalTokens: s.totalTokens || 0,
        totalTurns: s.totalTurns || 0
      })),
      activeSwarm,
      activeBoard,
      spriteTheme: cfg.spriteTheme,
      geminiMascotMode: cfg.geminiMascotMode,
      geminiMascotStyle: cfg.geminiMascotStyle
    };
  }

  const sseClients = new Map(); // res -> { swarmId }
  let sseTimer = null;

  function ensureSseLoop() {
    if (sseClients.size > 0 && !sseTimer) {
      let tick = 0;
      sseTimer = setInterval(() => {
        tick += 1;
        for (const [clientRes, meta] of sseClients.entries()) {
          const payload = buildStatePayload(meta.swarmId);
          const serialized = JSON.stringify(payload);
          if (serialized !== meta.lastHash) {
            meta.lastHash = serialized;
            try {
              clientRes.write(`event: update\ndata: ${serialized}\n\n`);
            } catch {}
          } else if (tick % 30 === 0) {
            try { clientRes.write(': ping\n\n'); } catch {}
          }
        }
      }, 500);
      if (typeof sseTimer.unref === 'function') sseTimer.unref();
    } else if (sseClients.size === 0 && sseTimer) {
      clearInterval(sseTimer);
      sseTimer = null;
    }
  }

  async function handleRequest(req, res) {
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${BIND_HOST}:${port || DEFAULT_PORT}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/ui.html')) {
      if (!validateToken(req, urlObj)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('unauthorized');
        return;
      }
      try {
        const rawHtml = fs.readFileSync(uiHtmlPath, 'utf8');
        const reqToken =
          urlObj.searchParams.get('token')?.trim() ||
          (typeof req.headers['x-sidecar-token'] === 'string' ? req.headers['x-sidecar-token'].trim() : '') ||
          '';
        const reqConvId =
          urlObj.searchParams.get('conversationId')?.trim() ||
          process.env.ANTIGRAVITY_CONVERSATION_ID ||
          '';
        const body = rewriteUiHtml(rawHtml, reqToken, reqConvId);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(body);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to load ui.html: ${err.message}`);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PRELOAD_JS);
      return;
    }

    if (req.method === 'GET' && pathname === '/pixel_sprites.js') {
      try {
        const js = fs.readFileSync(spritesJsPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(js);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to load pixel_sprites.js: ${err.message}`);
      }
      return;
    }

    if ((req.method !== 'GET' || pathname.startsWith('/api/')) && !validateToken(req, urlObj)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    // ---- SSE Stream ----
    if (req.method === 'GET' && pathname === '/api/events') {
      const swarmId = (urlObj.searchParams.get('swarmId') || '').trim();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive'
      });
      const initial = buildStatePayload(swarmId);
      const serialized = JSON.stringify(initial);
      res.write(`event: update\ndata: ${serialized}\n\n`);
      sseClients.set(res, { swarmId, lastHash: serialized });
      ensureSseLoop();
      req.on('close', () => {
        sseClients.delete(res);
        ensureSseLoop();
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      const swarmId = (urlObj.searchParams.get('swarmId') || '').trim();
      sendJson(res, 200, buildStatePayload(swarmId));
      return;
    }

    // ---- Gemini-chan Mascot Pack (Zero-dependency native zlib decode) ----
    if (req.method === 'GET' && pathname === '/api/mascot/meta') {
      const pack = loadMascotPack();
      if (!pack || !Array.isArray(pack.items)) {
        sendJson(res, 404, { ok: false, error: 'mascot_pack_not_found' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        width: pack.width || 64,
        height: pack.height || 64,
        items: pack.items.map((it) => ({
          id: it.id,
          title: it.title,
          n_frames: it.n_frames,
          sequence: it.sequence,
          durations: it.durations
        }))
      });
      return;
    }

    const mascotFrameMatch = /^\/api\/mascot\/frames\/(\d+)$/.exec(pathname);
    if (req.method === 'GET' && mascotFrameMatch) {
      const id = Number(mascotFrameMatch[1]);
      const pack = loadMascotPack();
      const item = pack && Array.isArray(pack.items) ? pack.items.find((x) => x.id === id) : null;
      if (!item || !item.b64) {
        sendJson(res, 404, { ok: false, error: 'mascot_item_not_found' });
        return;
      }
      let buf = mascotDecodedFrames.get(id);
      if (!buf) {
        try {
          buf = zlib.inflateSync(Buffer.from(item.b64, 'base64'));
          mascotDecodedFrames.set(id, buf);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: `decode_failed: ${err?.message || err}` });
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'private, max-age=3600'
      });
      res.end(buf);
      return;
    }

    // ---- Config & Providers ----
    if (req.method === 'GET' && pathname === '/api/config') {
      sendJson(res, 200, config.publicConfig(dataDir));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      try {
        const body = await readJsonBody(req);
        config.saveConfig(dataDir, body || {});
        runner.pumpQueue(dataDir);
        sendJson(res, 200, { ok: true, config: config.publicConfig(dataDir) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'bad_request' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/providers') {
      try {
        const body = await readJsonBody(req);
        const { provider } = config.upsertProvider(dataDir, body || {});
        sendJson(res, 200, { ok: true, providerId: provider.id, config: config.publicConfig(dataDir) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'bad_request' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/providers/import-legacy') {
      const resImport = config.importLegacyDshConfig(dataDir);
      sendJson(res, resImport.ok ? 200 : 404, { ...resImport, config: config.publicConfig(dataDir) });
      return;
    }

    const delProvMatch = /^\/api\/providers\/([^/]+)$/.exec(pathname);
    if (req.method === 'DELETE' && delProvMatch) {
      try {
        const id = decodeURIComponent(delProvMatch[1]);
        config.deleteProvider(dataDir, id);
        sendJson(res, 200, { ok: true, config: config.publicConfig(dataDir) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'bad_request' });
      }
      return;
    }

    const modelsProvMatch = /^\/api\/providers\/([^/]+)\/models$/.exec(pathname);
    if (req.method === 'GET' && modelsProvMatch) {
      const id = decodeURIComponent(modelsProvMatch[1]);
      const force = urlObj.searchParams.get('force') === '1';
      const result = await config.fetchProviderModels(dataDir, { providerId: id, force });
      sendJson(res, 200, { ...result, config: config.publicConfig(dataDir) });
      return;
    }

    const testProvMatch = /^\/api\/providers\/([^/]+)\/test$/.exec(pathname);
    if (req.method === 'POST' && testProvMatch) {
      const id = decodeURIComponent(testProvMatch[1]);
      const result = await config.testProviderConnection(dataDir, { providerId: id });
      sendJson(res, 200, result);
      return;
    }

    // ---- Subagent Tasks ----
    if (req.method === 'GET' && pathname === '/api/tasks') {
      const st = buildStatePayload();
      sendJson(res, 200, { tasks: st.tasks, summary: st.taskSummary });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/tasks/clear') {
      const result = store.clearFinishedTasks(dataDir, {});
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    const cancelTaskMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
    if (req.method === 'POST' && cancelTaskMatch) {
      const id = decodeURIComponent(cancelTaskMatch[1]);
      const result = runner.cancelTask(dataDir, id);
      sendJson(res, result.ok ? 200 : 404, result);
      return;
    }

    const diffTaskMatch = /^\/api\/tasks\/([^/]+)\/diff$/.exec(pathname);
    if (req.method === 'GET' && diffTaskMatch) {
      const id = decodeURIComponent(diffTaskMatch[1]);
      const result = runner.diffWorktree(dataDir, id);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    const applyTaskMatch = /^\/api\/tasks\/([^/]+)\/apply-worktree$/.exec(pathname);
    if (req.method === 'POST' && applyTaskMatch) {
      const id = decodeURIComponent(applyTaskMatch[1]);
      const body = await readJsonBody(req).catch(() => ({}));
      const result = runner.applyWorktree(dataDir, id, { cleanup: Boolean(body?.cleanup), commitMessage: body?.commitMessage });
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    const cleanupTaskMatch = /^\/api\/tasks\/([^/]+)\/cleanup-worktree$/.exec(pathname);
    if (req.method === 'POST' && cleanupTaskMatch) {
      const id = decodeURIComponent(cleanupTaskMatch[1]);
      const result = runner.cleanupWorktree(dataDir, id, { deleteBranch: true });
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    const detailTaskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && detailTaskMatch) {
      const id = decodeURIComponent(detailTaskMatch[1]);
      const task = store.getTask(dataDir, id, { reconcile: true });
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      const events = store.readLogs(dataDir, id, { tail: 250 });
      sendJson(res, 200, { task, events });
      return;
    }

    // ---- Swarms ----
    if (req.method === 'GET' && pathname === '/api/swarms') {
      const swarms = swarmStore.listSwarms(dataDir, { limit: 30 });
      sendJson(res, 200, { swarms });
      return;
    }

    // Demo Swarm generator for UI preview/testing right from the monitor
    if (req.method === 'POST' && pathname === '/api/swarms/demo') {
      const demo = createSampleShowcaseSwarm(dataDir);
      sendJson(res, 200, { ok: true, swarm: demo });
      return;
    }

    const swarmDetailMatch = /^\/api\/swarms\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && swarmDetailMatch) {
      const sid = decodeURIComponent(swarmDetailMatch[1]);
      const swarm = swarmStore.getSwarm(dataDir, sid);
      if (!swarm) return sendJson(res, 404, { error: 'not_found' });
      const board = swarmStore.readBoard(dataDir, sid, { sinceSeq: 0 });
      sendJson(res, 200, { swarm, board });
      return;
    }

    if (req.method === 'DELETE' && swarmDetailMatch) {
      const sid = decodeURIComponent(swarmDetailMatch[1]);
      try { swarmRunner.stopSwarm(dataDir, sid); } catch {}
      const result = swarmStore.deleteSwarm(dataDir, sid);
      sendJson(res, result.ok ? 200 : 404, result);
      return;
    }

    const swarmPostMatch = /^\/api\/swarms\/([^/]+)\/post$/.exec(pathname);
    if (req.method === 'POST' && swarmPostMatch) {
      try {
        const sid = decodeURIComponent(swarmPostMatch[1]);
        const body = await readJsonBody(req);
        const text = String(body?.text || '').trim();
        if (!text) return sendJson(res, 400, { ok: false, error: '消息不能为空' });
        const curSwarm = swarmStore.getSwarm(dataDir, sid);
        const ownedByLiveOther = curSwarm && curSwarm.ownerPid && curSwarm.ownerPid !== process.pid && store.isPidAlive(curSwarm.ownerPid);
        if (ownedByLiveOther) {
          const cmd = swarmStore.pushControlCommand(dataDir, sid, {
            type: 'post',
            from: body?.from || 'user',
            to: body?.to || [],
            channel: body?.channel || 'main',
            text
          });
          sendJson(res, 200, { ok: true, queuedForOwner: true, commandId: cmd.id });
        } else {
          const resPost = swarmRunner.postMessageToSwarm(dataDir, sid, {
            from: body?.from || 'user',
            to: body?.to || [],
            channel: body?.channel || 'main',
            text
          });
          sendJson(res, 200, resPost);
        }
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'bad_request' });
      }
      return;
    }

    const swarmControlMatch = /^\/api\/swarms\/([^/]+)\/control$/.exec(pathname);
    if (req.method === 'POST' && swarmControlMatch) {
      try {
        const sid = decodeURIComponent(swarmControlMatch[1]);
        const body = await readJsonBody(req);
        const action = String(body?.action || '').trim();
        const curSwarm = swarmStore.getSwarm(dataDir, sid);
        const ownedByLiveOther = curSwarm && curSwarm.ownerPid && curSwarm.ownerPid !== process.pid && store.isPidAlive(curSwarm.ownerPid);
        if (ownedByLiveOther && action !== 'set_coordinator') {
          const cmd = swarmStore.pushControlCommand(dataDir, sid, {
            type: action,
            member: body?.member,
            providerId: body?.providerId,
            model: body?.model,
            reasoningEffort: body?.reasoningEffort
          });
          sendJson(res, 200, { ok: true, queuedForOwner: true, commandId: cmd.id });
          return;
        }
        let result = { ok: false, error: '未知操作' };
        if (action === 'pause') result = swarmRunner.pauseSwarm(dataDir, sid);
        else if (action === 'resume') result = swarmRunner.resumeSwarm(dataDir, sid);
        else if (action === 'stop') result = swarmRunner.stopSwarm(dataDir, sid);
        else if (action === 'kill_member') result = swarmRunner.killMember(dataDir, sid, body?.member);
        else if (action === 'switch_model') result = swarmRunner.switchMemberModel(dataDir, sid, body?.member, body);
        else if (action === 'set_coordinator') result = swarmRunner.setCoordinatorModel(dataDir, sid, body);
        sendJson(res, result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'bad_request' });
      }
      return;
    }

    const swarmMemLogsMatch = /^\/api\/swarms\/([^/]+)\/members\/([^/]+)\/logs$/.exec(pathname);
    if (req.method === 'GET' && swarmMemLogsMatch) {
      const sid = decodeURIComponent(swarmMemLogsMatch[1]);
      const mem = decodeURIComponent(swarmMemLogsMatch[2]);
      const events = swarmStore.readMemberLogs(dataDir, sid, mem, { tail: 200 });
      sendJson(res, 200, { swarmId: sid, member: mem, events });
      return;
    }

    const swarmMemDiffMatch = /^\/api\/swarms\/([^/]+)\/members\/([^/]+)\/diff$/.exec(pathname);
    if (req.method === 'GET' && swarmMemDiffMatch) {
      const sid = decodeURIComponent(swarmMemDiffMatch[1]);
      const mem = decodeURIComponent(swarmMemDiffMatch[2]);
      const result = swarmRunner.diffMemberWorktree(dataDir, sid, mem);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    const swarmMemApplyMatch = /^\/api\/swarms\/([^/]+)\/members\/([^/]+)\/apply-worktree$/.exec(pathname);
    if (req.method === 'POST' && swarmMemApplyMatch) {
      const sid = decodeURIComponent(swarmMemApplyMatch[1]);
      const mem = decodeURIComponent(swarmMemApplyMatch[2]);
      const body = await readJsonBody(req).catch(() => ({}));
      const result = swarmRunner.applyMemberWorktree(dataDir, sid, mem, {
        cleanup: Boolean(body?.cleanup),
        commitMessage: body?.commitMessage
      });
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    const swarmMemCleanMatch = /^\/api\/swarms\/([^/]+)\/members\/([^/]+)\/cleanup-worktree$/.exec(pathname);
    if (req.method === 'POST' && swarmMemCleanMatch) {
      const sid = decodeURIComponent(swarmMemCleanMatch[1]);
      const mem = decodeURIComponent(swarmMemCleanMatch[2]);
      const result = swarmRunner.cleanupMemberWorktree(dataDir, sid, mem, { deleteBranch: true });
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err?.message || 'internal_error' });
      }
    });
  });

  function start(listenPort = port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, BIND_HOST, () => {
        server.off('error', reject);
        resolve(server);
      });
    });
  }

  function close() {
    for (const clientRes of sseClients.keys()) {
      try { clientRes.end(); } catch {}
    }
    sseClients.clear();
    ensureSseLoop();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, start, close, dataDir };
}

function createSampleShowcaseSwarm(dataDir) {
  const now = Date.now();
  const swarmId = `swm-demo-${now.toString(36)}`;
  const t0 = new Date(now - 9 * 60 * 1000).toISOString();
  const swarm = {
    swarmId,
    title: 'Multi-Model Open Swarm Showcase',
    goal: '演示异构模型蜂群协作：DeepSeek 蓝鲸写核心逻辑、GPT 银白小龙写 API 层、Claude 橘怪做审查、Gemini 紫猫做前端渲染。',
    cwd: process.cwd(),
    status: 'completed',
    createdAt: t0,
    updatedAt: new Date(now).toISOString(),
    finishedAt: new Date(now).toISOString(),
    coordinatorModel: 'Gemini Neon (High)',
    coordinatorFamily: 'gemini',
    coordinatorSummary: '多模型异构蜂群协作已完成：核心模块、接口层、前端看板与双轮审查验收全部通过。',
    coordinatorLastSeq: 8,
    lastSeq: 0,
    messageCount: 0,
    totalTurns: 8,
    totalTokens: 48620,
    progress: { done: 5, total: 5 },
    limits: { maxTotalTurns: 24, maxMemberTurns: 6, pingPongThreshold: 3, defaultWorktree: true },
    groups: [
      { id: 'core', title: 'Core Engine & Store', summary: '状态机与原子持久化底座就绪', status: 'completed', tasksTotal: 1, tasksDone: 1, manualProgress: false, memberNames: ['core-ds'] },
      { id: 'api', title: 'OpenAI Multi-Provider API', summary: '多渠道端点路由与限流退避', status: 'completed', tasksTotal: 1, tasksDone: 1, manualProgress: false, memberNames: ['api-gpt'] },
      { id: 'ui', title: 'Hexagon Swarm Dashboard', summary: '像素蜂巢关系图与时间轴回放', status: 'completed', tasksTotal: 1, tasksDone: 1, manualProgress: false, memberNames: ['ui-gemini'] },
      { id: 'verify', title: 'Code & Security Audit', summary: '双轮静态审查与边界熔断验证', status: 'completed', tasksTotal: 2, tasksDone: 2, manualProgress: false, memberNames: ['audit-claude', 'perf-bee'] }
    ],
    members: {
      'core-ds': { name: 'core-ds', role: 'author', readOnly: false, description: '构建状态机与并发调度底座', groupId: 'core', providerId: 'opencode-go', providerName: 'OpenCode Go', model: 'deepseek-v4.1-flash', family: 'deepseek', color: '#38bdf8', status: 'done', activity: 'done', turnCount: 2, lastSeq: 0, lastSummary: '', changedFiles: ['lib/swarm_runner.cjs'], usage: { totalTokens: 13200 } },
      'api-gpt': { name: 'api-gpt', role: 'author', readOnly: false, description: '实现多 Provider 协议适配层', groupId: 'api', providerId: 'openai', providerName: 'OpenAI', model: 'gpt-4.1', family: 'gpt', color: '#94a3b8', status: 'done', activity: 'done', turnCount: 2, lastSeq: 0, lastSummary: '', changedFiles: ['lib/config.cjs'], usage: { totalTokens: 11800 } },
      'ui-gemini': { name: 'ui-gemini', role: 'author', readOnly: false, description: '绘制六边形蜂巢与像素动效', groupId: 'ui', providerId: 'openrouter', providerName: 'OpenRouter', model: 'gemini-2.5-pro', family: 'gemini', color: '#a78bfa', status: 'done', activity: 'done', turnCount: 2, lastSeq: 0, lastSummary: '', changedFiles: ['sidecars/monitor/ui.html'], usage: { totalTokens: 10940 } },
      'audit-claude': { name: 'audit-claude', role: 'verifier', readOnly: true, description: '只读审查并发锁、路径越界与 diff', groupId: 'verify', providerId: 'openrouter', providerName: 'OpenRouter', model: 'claude-sonnet-4', family: 'claude', color: '#fb923c', status: 'done', activity: 'done', turnCount: 1, lastSeq: 0, lastSummary: '', changedFiles: [], usage: { totalTokens: 7880 } },
      'perf-bee': { name: 'perf-bee', role: 'verifier', readOnly: true, description: '执行压测与乒乓熔断回归', groupId: 'verify', providerId: 'opencode-go', providerName: 'OpenCode Go', model: 'kimi-k3.1-pro', family: 'bee', color: '#34d399', status: 'done', activity: 'done', turnCount: 1, lastSeq: 0, lastSummary: '', changedFiles: [], usage: { totalTokens: 4800 } }
    },
    stallReason: ''
  };
  swarmStore.saveSwarm(dataDir, swarm);

  const demoMsgs = [
    { from: 'coordinator', to: ['core-ds', 'api-gpt', 'ui-gemini'], text: '@core-ds @api-gpt @ui-gemini 启动多模型蜂群协同：各自分别实现调度引擎、多 Provider 适配与蜂巢看板，完成后 @audit-claude 交叉审查。' },
    { from: 'core-ds', to: ['audit-claude'], text: '@audit-claude 已完成休眠-唤醒状态机与乒乓死循环熔断，改动见 lib/swarm_runner.cjs，请只读审查 worktree diff。' },
    { from: 'api-gpt', to: ['audit-claude'], text: '@audit-claude 多 Provider 模型库与本地 Ollama 无 Key 兼容已完成，支持 /models 动态拉取，请查收。' },
    { from: 'audit-claude', to: ['core-ds', 'ui-gemini'], text: '@core-ds 状态机并发锁逻辑扎实；@ui-gemini 提醒：蜂巢 Canvas 需兼容高分屏 DPR 缩放避免模糊。' },
    { from: 'ui-gemini', to: ['perf-bee', 'coordinator'], text: '@perf-bee @coordinator [done] 已补齐 DPR 锐利像素渲染与 1×/2×/4× 时间轴回放，六边形蜂巢与提及图双视角就绪。' },
    { from: 'core-ds', to: ['coordinator'], text: '@coordinator [done] 核心引擎与跨进程 inbox 控制指令已全部通过回归。' },
    { from: 'api-gpt', to: ['coordinator'], text: '@coordinator [done] 多 Provider 连通性测试与动态 /models 拉取已验收。' },
    { from: 'perf-bee', to: ['coordinator'], text: '@coordinator [done] 乒乓熔断与并发压测全部通过（0 报错），多模型异构蜂群可收官合并！' }
  ];
  for (const m of demoMsgs) {
    swarmStore.appendBoardMessage(dataDir, swarmId, m);
  }
  const finalSwarm = swarmStore.getSwarm(dataDir, swarmId);
  swarmStore.recomputeGroupsAndProgress(finalSwarm);
  return swarmStore.saveSwarm(dataDir, finalSwarm);
}

if (require.main === module) {
  const instance = createMonitorServer();
  instance.start().then(() => {
    const addr = instance.server.address();
    console.log(`[agy-open-swarm monitor] listening on http://${BIND_HOST}:${addr.port}`);
  }).catch((err) => {
    console.error('[agy-open-swarm monitor] failed to start:', err);
    process.exit(1);
  });
}

module.exports = { createMonitorServer, createSampleShowcaseSwarm };
