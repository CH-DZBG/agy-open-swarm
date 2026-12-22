'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const config = require('../lib/config.cjs');
const runner = require('../lib/runner.cjs');
const mcp = require('../mcp/server.cjs');
const { createMonitorServer } = require('../sidecars/monitor/server.cjs');

function makeTempDir(prefix = 'osw-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'tester'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'tester@local'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'hello world\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
}

test('multi-provider config: CRUD, family detection, local no-key auth, and /models fetch', async () => {
  const dataDir = makeTempDir('osw-cfg-');
  try {
    assert.equal(config.detectModelFamily('deepseek-v4.1-flash'), 'deepseek');
    assert.equal(config.detectModelFamily('gpt-4.1'), 'gpt');
    assert.equal(config.detectModelFamily('o4-mini'), 'gpt');
    assert.equal(config.detectModelFamily('claude-sonnet-4'), 'claude');
    assert.equal(config.detectModelFamily('gemini-2.5-pro'), 'gemini');
    assert.equal(config.detectModelFamily('Gemini Neon (High)'), 'gemini');
    assert.equal(config.detectModelFamily('Gemini Helium'), 'gemini');
    assert.equal(config.detectModelFamily('kimi-k3.1-pro'), 'bee');

    const sprites = require('../sidecars/monitor/pixel_sprites.js');
    assert.equal(sprites.pickFrame('gemini', 'waiting', 0).mode, 'sleep');
    assert.equal(sprites.pickFrame('deepseek', 'done', 2).mode, 'joy');
    assert.equal(sprites.pickFrame('gpt', 'failed', 1).mode, 'dizzy');
    assert.equal(sprites.pickFrame('claude', 'stalled', 0).mode, 'dizzy');
    assert.equal(sprites.resolveSpriteKind('bee', 'mixed'), 'bee');
    assert.equal(sprites.resolveSpriteKind('gpt', 'mixed'), 'gpt');

    config.upsertProvider(dataDir, {
      id: 'local-ollama',
      name: 'Local Ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'deepseek-r1:14b'
    });
    const authLocal = config.resolveProviderAuth(dataDir, { providerId: 'local-ollama' });
    assert.equal(authLocal.isLocal, true);
    assert.equal(authLocal.keySource, 'local-no-key');
    assert.equal(authLocal.model, 'deepseek-r1:14b');

    const mockFetch = async (url) => {
      assert.match(String(url), /\/models$/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'gpt-4.1', name: 'GPT 4.1' },
            { id: 'text-embedding-3-small', name: 'Embedding' },
            { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }
          ]
        })
      };
    };

    const fetched = await config.fetchProviderModels(dataDir, {
      providerId: 'local-ollama',
      force: true,
      fetchImpl: mockFetch
    });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.models.length, 2);
    assert.equal(fetched.models.find((m) => m.id === 'gpt-4.1').family, 'gpt');
    assert.equal(fetched.models.find((m) => m.id === 'claude-sonnet-4').family, 'claude');

    config.deleteProvider(dataDir, 'local-ollama');
    const pub = config.publicConfig(dataDir);
    assert.equal(pub.providers.some((p) => p.id === 'local-ollama'), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('subagent mode: run task with worktree isolation, diff, apply, and cleanup', async () => {
  const dataDir = makeTempDir('osw-data-');
  const repoDir = makeTempDir('osw-repo-');
  initGitRepo(repoDir);

  let step = 0;
  const mockFetch = async () => {
    step += 1;
    if (step === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'tc1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'src/app.js', content: 'console.log("open swarm");\n' })
                }
              }]
            }
          }]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
        choices: [{ message: { role: 'assistant', content: '已创建 src/app.js' } }]
      })
    };
  };

  try {
    config.upsertProvider(dataDir, {
      id: 'mock-prov',
      name: 'Mock OpenAI',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-test-secret-123456',
      defaultModel: 'gpt-4.1',
      setAsDefault: true
    });

    const res = await runner.runTask({
      dataDir,
      cwd: repoDir,
      providerId: 'mock-prov',
      model: 'gpt-4.1',
      task: 'Create src/app.js',
      worktree: true,
      fetchImpl: mockFetch,
      retryBaseDelayMs: 5
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.family, 'gpt');
    assert.equal(res.usage.totalTokens, 310);
    assert.ok(res.changedFiles.includes('src/app.js'));
    assert.equal(fs.existsSync(path.join(repoDir, 'src/app.js')), false, '主分支尚未合并，不应被修改');

    const diff = runner.diffWorktree(dataDir, res.taskId);
    assert.equal(diff.ok, true);
    assert.match(diff.patch, /open swarm/);

    const applied = runner.applyWorktree(dataDir, res.taskId, { cleanup: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.merged, true);
    assert.equal(applied.cleaned, true);
    assert.equal(fs.existsSync(path.join(repoDir, 'src/app.js')), true, '合并后主分支应包含新文件');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('MCP server & Monitor Sidecar endpoints smoke test', async () => {
  const dataDir = makeTempDir('osw-srv-');
  const mon = createMonitorServer({ dataDir, port: 0, token: 'tok123' });
  try {
    const handler = mcp.createMcpHandler({ dataDir });
    const listRes = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('open_swarm_list_providers'));
    assert.ok(toolNames.includes('worker_run_task'));
    assert.ok(toolNames.includes('swarm_create'));
    assert.ok(toolNames.includes('swarm_add_member'));

    await mon.start(0);
    const port = mon.server.address().port;

    const unauth = await fetch(`http://127.0.0.1:${port}/api/config`);
    assert.equal(unauth.status, 401);

    const cfgRes = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { 'X-Sidecar-Token': 'tok123' }
    });
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    assert.ok(Array.isArray(cfgJson.providers) && cfgJson.providers.length >= 1);

    const demoRes = await fetch(`http://127.0.0.1:${port}/api/swarms/demo`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': 'tok123' }
    });
    assert.equal(demoRes.status, 200);
    const demoJson = await demoRes.json();
    assert.equal(demoJson.ok, true);
    assert.equal(demoJson.swarm.groups.length, 4);

    const spriteRes = await fetch(`http://127.0.0.1:${port}/pixel_sprites.js`);
    assert.equal(spriteRes.status, 200);
    const spriteText = await spriteRes.text();
    assert.match(spriteText, /PixelSprites/);

    const mascotMetaRes = await fetch(`http://127.0.0.1:${port}/api/mascot/meta`, {
      headers: { 'X-Sidecar-Token': 'tok123' }
    });
    assert.equal(mascotMetaRes.status, 200);
    const mascotMeta = await mascotMetaRes.json();
    assert.equal(mascotMeta.ok, true);
    assert.equal(mascotMeta.items.length, 12);

    const mascotFrameRes = await fetch(`http://127.0.0.1:${port}/api/mascot/frames/1`, {
      headers: { 'X-Sidecar-Token': 'tok123' }
    });
    assert.equal(mascotFrameRes.status, 200);
    const frameBuf = await mascotFrameRes.arrayBuffer();
    assert.equal(frameBuf.byteLength, 8 * 64 * 64 * 4);
  } finally {
    await mon.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
