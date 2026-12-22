'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const config = require('../lib/config.cjs');
const swarmStore = require('../lib/swarm_store.cjs');
const swarmRunner = require('../lib/swarm_runner.cjs');

function makeTempDir(prefix = 'osw-swm-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'tester'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'tester@local'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'exports.val = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
}

test('open swarm: multi-model author <-> read-only verifier collaboration and worktree merge', async () => {
  const dataDir = makeTempDir('osw-swm-data-');
  const repoDir = makeTempDir('osw-swm-repo-');
  initGitRepo(repoDir);

  config.upsertProvider(dataDir, {
    id: 'prov-ds',
    name: 'DS Mock',
    baseUrl: 'https://ds.mock/v1',
    apiKey: 'sk-ds-123456',
    defaultModel: 'deepseek-v4.1-flash'
  });
  config.upsertProvider(dataDir, {
    id: 'prov-claude',
    name: 'Claude Mock',
    baseUrl: 'https://claude.mock/v1',
    apiKey: 'sk-cl-123456',
    defaultModel: 'claude-sonnet-4'
  });

  // Track steps per model
  let dsCall = 0;
  let claudeCall = 0;

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.model === 'deepseek-v4.1-flash') {
      dsCall += 1;
      if (dsCall === 1) {
        // Turn 1 Step 1: write buggy code
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'ds1',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'math.js', content: 'exports.add = (a, b) => a - b;\n' })
                  }
                }]
              }
            }]
          })
        };
      }
      if (dsCall === 2) {
        // Turn 1 Step 2: notify @verifier
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'ds2',
                  type: 'function',
                  function: {
                    name: 'post_message',
                    arguments: JSON.stringify({ text: '@verifier math.js 已写完，请审查 diff。' })
                  }
                }]
              }
            }]
          })
        };
      }
      if (dsCall === 3) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
            choices: [{ message: { role: 'assistant', content: '已通知 verifier 审查。' } }]
          })
        };
      }
      if (dsCall === 4) {
        // Turn 2 (woken by verifier!): fix bug
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'ds4',
                  type: 'function',
                  function: {
                    name: 'edit_file',
                    arguments: JSON.stringify({ path: 'math.js', old_text: 'a - b', new_text: 'a + b' })
                  }
                }]
              }
            }]
          })
        };
      }
      if (dsCall === 5) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'ds5',
                  type: 'function',
                  function: {
                    name: 'post_message',
                    arguments: JSON.stringify({ text: '@verifier @coordinator [done] 已修复为 a + b，请终审！' })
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
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          choices: [{ message: { role: 'assistant', content: '修复完成。' } }]
        })
      };
    }

    // Verifier (Claude)
    claudeCall += 1;
    if (claudeCall === 1) {
      // Inspect coder's worktree diff
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'cl1',
                type: 'function',
                function: {
                  name: 'read_member_diff',
                  arguments: JSON.stringify({ member: 'coder' })
                }
              }]
            }
          }]
        })
      };
    }
    if (claudeCall === 2) {
      // Verify that tool result actually contains "a - b"
      const lastToolMsg = body.messages[body.messages.length - 1];
      assert.match(lastToolMsg.content, /a - b/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'cl2',
                type: 'function',
                function: {
                  name: 'post_message',
                  arguments: JSON.stringify({ text: '@coder 发现 Bug：math.js 写成了 a - b，请改为 a + b！' })
                }
              }]
            }
          }]
        })
      };
    }
    if (claudeCall === 3) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          choices: [{ message: { role: 'assistant', content: '已打回 coder 修复。' } }]
        })
      };
    }
    if (claudeCall === 4) {
      // Turn 2 of verifier: confirm fix and mark [done]
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'cl4',
                type: 'function',
                function: {
                  name: 'post_message',
                  arguments: JSON.stringify({ text: '@coordinator [done] 复审通过，math.js 已修正。' })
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
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        choices: [{ message: { role: 'assistant', content: '验收完毕。' } }]
      })
    };
  };

  try {
    const swarm = swarmRunner.createSwarm({
      dataDir,
      cwd: repoDir,
      title: 'Math Lib Swarm',
      goal: 'Implement and verify math.js',
      groups: [
        { id: 'impl', title: 'Implementation', summary: 'Write math.js' },
        { id: 'review', title: 'Code Review', summary: 'Audit diff' }
      ],
      fetchImpl: mockFetch,
      retryBaseDelayMs: 5
    });

    swarmRunner.addMember({
      dataDir,
      swarmId: swarm.swarmId,
      name: 'verifier',
      role: 'verifier',
      groupId: 'review',
      providerId: 'prov-claude',
      model: 'claude-sonnet-4',
      description: 'Read-only code reviewer',
      fetchImpl: mockFetch
    });

    swarmRunner.addMember({
      dataDir,
      swarmId: swarm.swarmId,
      name: 'coder',
      role: 'author',
      groupId: 'impl',
      providerId: 'prov-ds',
      model: 'deepseek-v4.1-flash',
      description: 'Implement math.js',
      brief: '请创建 math.js 实现加法并 @verifier 审查',
      fetchImpl: mockFetch
    });

    const waited = await swarmRunner.waitSwarm(dataDir, swarm.swarmId, { timeoutSec: 15, waitFor: 'all_idle' });
    assert.equal(waited.timedOut, false);
    assert.equal(waited.swarm.status, 'completed');
    assert.equal(waited.swarm.members.coder.status, 'done');
    assert.equal(waited.swarm.members.verifier.status, 'done');
    assert.equal(waited.swarm.members.coder.family, 'deepseek');
    assert.equal(waited.swarm.members.verifier.family, 'claude');

    const board = swarmStore.readBoard(dataDir, swarm.swarmId);
    assert.ok(board.length >= 5);

    const diff = swarmRunner.diffMemberWorktree(dataDir, swarm.swarmId, 'coder');
    assert.equal(diff.ok, true);
    assert.match(diff.patch, /a \+ b/);

    const applied = swarmRunner.applyMemberWorktree(dataDir, swarm.swarmId, 'coder', { cleanup: true });
    assert.equal(applied.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'math.js'), 'utf8').trim(), 'exports.add = (a, b) => a + b;');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('open swarm: ping-pong no-change circuit breaker triggers [stall] automatically', async () => {
  const dataDir = makeTempDir('osw-stall-data-');
  const repoDir = makeTempDir('osw-stall-repo-');
  initGitRepo(repoDir);

  config.upsertProvider(dataDir, {
    id: 'mock-pp',
    name: 'Mock PingPong',
    baseUrl: 'https://pp.mock/v1',
    apiKey: 'sk-pp-123456',
    defaultModel: 'gpt-4.1',
    setAsDefault: true
  });

  // Two authors endlessly thanking each other without changing any files
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const sys = body.messages[0]?.content || '';
    const isAlice = sys.includes('`@alice`');
    const peer = isAlice ? 'bob' : 'alice';
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        choices: [{ message: { role: 'assistant', content: `@${peer} 谢谢你的反馈，继续加油！` } }]
      })
    };
  };

  try {
    const swarm = swarmRunner.createSwarm({
      dataDir,
      cwd: repoDir,
      title: 'PingPong Breaker Test',
      limits: { maxTotalTurns: 20, maxMemberTurns: 10, pingPongThreshold: 2, defaultWorktree: false },
      fetchImpl: mockFetch,
      retryBaseDelayMs: 5
    });

    swarmRunner.addMember({ dataDir, swarmId: swarm.swarmId, name: 'bob', role: 'author', worktree: false, fetchImpl: mockFetch });
    swarmRunner.addMember({
      dataDir,
      swarmId: swarm.swarmId,
      name: 'alice',
      role: 'author',
      worktree: false,
      brief: '@alice 和 @bob 聊个天',
      fetchImpl: mockFetch
    });

    const waited = await swarmRunner.waitSwarm(dataDir, swarm.swarmId, { timeoutSec: 15, waitFor: 'all_idle' });
    assert.equal(waited.timedOut, false);
    assert.equal(waited.swarm.status, 'stalled');
    assert.match(waited.swarm.stallReason, /乒乓死循环保护/);

    const board = swarmStore.readBoard(dataDir, swarm.swarmId);
    assert.ok(board.some((m) => m.tag === 'stall'));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('swarm_store: monotonic seq under burst writes and strict prefix tag detection', () => {
  const dataDir = makeTempDir('osw-seq-');
  try {
    assert.equal(swarmStore.detectTag('@ds-1 请完成后发送 `@coordinator [done]`'), '');
    assert.equal(swarmStore.detectTag('@coordinator [done] 全部审计通过'), 'done');
    assert.equal(swarmStore.detectTag('[blocked] 缺少依赖'), 'blocked');
    assert.equal(swarmStore.detectTag('@coordinator [stall] 熔断'), 'stall');

    const s = swarmRunner.createSwarm({ dataDir, cwd: process.cwd(), title: 'Seq Burst Test' });
    const seqs = [];
    for (let i = 0; i < 10; i++) {
      // Simulate stale lastSeq overwrite in swarm.json before each append
      const stale = swarmStore.getSwarm(dataDir, s.swarmId);
      stale.lastSeq = 0;
      swarmStore.saveSwarm(dataDir, stale);
      const { message } = swarmStore.appendBoardMessage(dataDir, s.swarmId, {
        from: 'coordinator',
        text: `burst msg ${i + 1}`
      });
      seqs.push(message.seq);
    }
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // P0 regression: '..' must never traverse out of swarms dir or delete dataDir
    const delRes = swarmStore.deleteSwarm(dataDir, '..');
    assert.equal(delRes.ok, false);
    assert.equal(fs.existsSync(dataDir), true);

    // Code spans must not trigger @all broadcast mentions
    const mentions = swarmStore.extractMentions('@coordinator 讨论代码里的 `@all` 与 ```\n@bob\n``` 不应触发广播');
    assert.deepEqual(mentions, ['coordinator']);

    // P1 regression: readOnly verifier must block run_shell even if allowShell=true
    const sandbox = require('../lib/tools_sandbox.cjs');
    return sandbox.executeTool('run_shell', { command: 'echo hi' }, { cwd: process.cwd(), allowShell: true, readOnly: true })
      .then((out) => assert.match(String(out), /只读模式/));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
