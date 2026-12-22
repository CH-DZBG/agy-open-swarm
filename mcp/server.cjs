'use strict';

const store = require('../lib/store.cjs');
const config = require('../lib/config.cjs');
const defaultRunner = require('../lib/runner.cjs');
const swarmStore = require('../lib/swarm_store.cjs');
const defaultSwarmRunner = require('../lib/swarm_runner.cjs');

const SERVER_INFO = {
  name: 'agy-open-swarm',
  version: '1.0.0'
};

const MONITOR_URL = 'sidecar://agy-open-swarm/monitor/ui.html';

const TOOLS = [
  // ==================== Provider & Model Pool ====================
  {
    name: 'open_swarm_list_providers',
    description: '列出已配置的全部外部 OpenAI 兼容 API Provider 与模型列表，以及当前默认配置（密钥已脱敏），便于在子代理或蜂群模式中按角色混编选模型。',
    inputSchema: { type: 'object', properties: {} }
  },

  // ==================== Mode A: Subagent (Master-Worker) ====================
  {
    name: 'worker_run_task',
    description: '【子代理模式】派发一个编码/重构/单测任务给任意 OpenAI 兼容 API 模型并等待完成，返回 sessionId、修改的文件列表、git diff 摘要、Token 统计与最终结果。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '明确的任务说明：目标、涉及文件路径、接口约束与编码要求' },
        cwd: { type: 'string', description: '目标项目工作目录绝对路径' },
        providerId: { type: 'string', description: '可选 Provider ID（如 opencode-go / deepseek / openai / openrouter / ollama），默认使用看板默认 Provider' },
        model: { type: 'string', description: '可选模型 ID，默认使用对应 Provider 或全局默认模型' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: '推理强度' },
        language: { type: 'string', enum: ['zh', 'en', 'auto'], description: '思考与回复语言，默认 zh' },
        allowShell: { type: 'boolean', description: '是否允许子代理自行执行终端命令，默认 false' },
        worktree: { type: 'boolean', description: '是否在独立 git worktree 中隔离执行，默认 false' },
        maxSteps: { type: 'number', description: '最大工具调用步数，默认 25（1..60）' },
        timeoutSec: { type: 'number', description: '超时时间（秒），默认 300，最大 900' }
      },
      required: ['task', 'cwd']
    }
  },
  {
    name: 'worker_start_task',
    description: '【子代理模式】异步在后台启动一个子代理任务并立即返回 taskId，适合并行多个独立子任务，启动后配合 worker_wait_tasks 批量收口。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '明确的任务说明' },
        cwd: { type: 'string', description: '目标项目工作目录绝对路径' },
        sessionId: { type: 'string', description: '可选：基于已有 sessionId 续跑' },
        providerId: { type: 'string', description: '可选 Provider ID' },
        model: { type: 'string', description: '可选模型 ID' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        language: { type: 'string', enum: ['zh', 'en', 'auto'] },
        allowShell: { type: 'boolean', description: '默认 false' },
        worktree: { type: 'boolean', description: '多任务并发写同一仓库时强烈建议开启' },
        maxSteps: { type: 'number' },
        timeoutSec: { type: 'number' }
      },
      required: ['task', 'cwd']
    }
  },
  {
    name: 'worker_continue_session',
    description: '【子代理模式】沿用之前的 sessionId 发送审查意见或返工要求，保留上下文继续修改（自动沿用原 Provider、模型与未清理的 worktree）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '此前返回的 sessionId' },
        feedback: { type: 'string', description: '具体审查意见或返工要求' },
        cwd: { type: 'string', description: '目标项目工作目录绝对路径' },
        providerId: { type: 'string', description: '可选：切换 Provider' },
        model: { type: 'string', description: '可选：切换模型' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        allowShell: { type: 'boolean' },
        maxSteps: { type: 'number' },
        timeoutSec: { type: 'number' }
      },
      required: ['sessionId', 'feedback', 'cwd']
    }
  },
  {
    name: 'worker_wait_tasks',
    description: '【子代理模式】批量阻塞等待多个 worker_start_task 任务完成，避免高频轮询。',
    inputSchema: {
      type: 'object',
      properties: {
        taskIds: { type: 'array', items: { type: 'string' }, description: '等待的 taskId 列表' },
        mode: { type: 'string', enum: ['all', 'any'], description: 'all 等全部完成（默认）；any 任一完成即返回' },
        timeoutSec: { type: 'number', description: '软超时秒数，默认 60，最大 120' }
      },
      required: ['taskIds']
    }
  },
  {
    name: 'worker_task_status',
    description: '【子代理模式】查询任务状态与摘要；排错时传 includeLogs: true 获取最近日志。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        limit: { type: 'number' },
        includeLogs: { type: 'boolean' },
        logTail: { type: 'number' }
      }
    }
  },
  {
    name: 'worker_cancel_task',
    description: '【子代理模式】强制停止正在运行或排队中的子代理任务。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId']
    }
  },
  {
    name: 'worker_diff_worktree',
    description: '【子代理模式】查看指定任务 worktree 的完整 git diff 与新增文件补丁。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId']
    }
  },
  {
    name: 'worker_apply_worktree',
    description: '【子代理模式】提交并合并指定任务 worktree 回主仓库当前分支（遇冲突自动回滚）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        cleanup: { type: 'boolean', description: '合并成功后自动清理 worktree 与分支' },
        commitMessage: { type: 'string' }
      },
      required: ['taskId']
    }
  },
  {
    name: 'worker_cleanup_worktree',
    description: '【子代理模式】清理指定任务的临时 git worktree 目录与分支。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        deleteBranch: { type: 'boolean' }
      },
      required: ['taskId']
    }
  },

  // ==================== Mode B: Open Swarm ====================
  {
    name: 'swarm_create',
    description: '【蜂群模式】创建一个新的开放蜂群会话，定义目标、线程分组（groups，将在看板展示为任务线程与六边形蜂巢）以及防烧额度熔断上限。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '蜂群标题（简短清晰）' },
        goal: { type: 'string', description: '蜂群总体目标说明' },
        cwd: { type: 'string', description: '目标项目工作目录绝对路径' },
        coordinatorModel: { type: 'string', description: '可选：当前主导/协调者模型名称（如 Gemini Neon、Claude Opus、DeepSeek V4、GPT-4.1），看板中央皇冠主宠将自动切换为该模型的像素形象' },
        groups: {
          type: 'array',
          description: '可选：预先划分的线程分组，每个分组在关系图中对应一个蜂巢六边形',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              summary: { type: 'string' },
              tasksTotal: { type: 'number' }
            },
            required: ['id', 'title']
          }
        },
        limits: {
          type: 'object',
          description: '可选：防死循环熔断上限',
          properties: {
            maxTotalTurns: { type: 'number', description: '整个蜂群最大总唤醒轮数（默认 24）' },
            maxMemberTurns: { type: 'number', description: '单成员最大唤醒轮数（默认 6）' },
            pingPongThreshold: { type: 'number', description: '连续无文件改动互 @ 熔断阈值（默认 3）' },
            defaultWorktree: { type: 'boolean', description: '写入型成员是否默认启用 worktree 隔离（默认 true）' }
          }
        }
      },
      required: ['title', 'cwd']
    }
  },
  {
    name: 'swarm_add_member',
    description: '【蜂群模式】往蜂群中添加一名命名 Worker，可独立指定任意 Provider + 模型、角色（author/verifier/planner）、所属线程分组与初始任务 brief（写入后立即唤醒开始干活）。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        name: { type: 'string', description: '成员代号（小写字母/数字/-/_，如 coder-auth、verifier）' },
        role: { type: 'string', enum: ['author', 'verifier', 'planner', 'custom'], description: 'verifier 默认只读并可通过 read_member_diff 审查他人 worktree' },
        description: { type: 'string', description: '一句话职责描述（显示在成员列表与蜂巢卡片）' },
        groupId: { type: 'string', description: '归属线程分组 ID' },
        groupTitle: { type: 'string', description: '若分组不存在，自动创建分组时的标题' },
        providerId: { type: 'string', description: '可选：该成员独立使用的 API Provider ID' },
        model: { type: 'string', description: '可选：该成员独立使用的模型 ID（自动匹配对应像素小宠）' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        language: { type: 'string', enum: ['zh', 'en', 'auto'] },
        allowShell: { type: 'boolean', description: '是否允许该成员执行终端命令，默认 false' },
        worktree: { type: 'boolean', description: '是否独立 git worktree 隔离（author 默认 true，verifier 默认 false）' },
        brief: { type: 'string', description: '发到消息板的初始任务说明（非空时将自动以 @coordinator 身份发布并立即唤醒该成员）' }
      },
      required: ['swarmId', 'name']
    }
  },
  {
    name: 'swarm_post',
    description: '【蜂群模式】以 @coordinator 身份向共享消息板发送消息，包含 @member 或 @all 会立即唤醒对应成员（也能解除熔断继续返工）；发 `[done] <总结>` 且不 @ 任何人可宣告整个蜂群收官。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        text: { type: 'string', description: '消息正文，包含 @member_name 可唤醒指定成员' },
        to: { type: 'array', items: { type: 'string' }, description: '可选显式目标成员名列表' },
        channel: { type: 'string', description: '频道名，默认 main' }
      },
      required: ['swarmId', 'text']
    }
  },
  {
    name: 'swarm_wait',
    description: '【蜂群模式】阻塞等待蜂群进展：等所有活跃成员进入空闲/完成/熔断（waitFor: "all_idle"，默认），或等任一新消息到达（waitFor: "any_message"）。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        sinceSeq: { type: 'number', description: '仅返回 seq > sinceSeq 的新增消息' },
        waitFor: { type: 'string', enum: ['all_idle', 'any_message'], description: '默认 all_idle' },
        timeoutSec: { type: 'number', description: '软超时秒数（默认 60，最大 120）' }
      },
      required: ['swarmId']
    }
  },
  {
    name: 'swarm_read_board',
    description: '【蜂群模式】读取蜂群共享消息板的历史或新增消息。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        sinceSeq: { type: 'number' },
        channel: { type: 'string' },
        member: { type: 'string' },
        limit: { type: 'number' }
      },
      required: ['swarmId']
    }
  },
  {
    name: 'swarm_status',
    description: '【蜂群模式】查看某个蜂群的完整状态（概览、线程进度、所有成员状态与 Token），或不传 swarmId 列出最近蜂群。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        limit: { type: 'number' }
      }
    }
  },
  {
    name: 'swarm_update_group',
    description: '【蜂群模式】更新某个线程分组的标题、摘要或任务完成数（同步反映在看板概览与蜂巢图）。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        groupId: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        status: { type: 'string' },
        tasksTotal: { type: 'number' },
        tasksDone: { type: 'number' }
      },
      required: ['swarmId', 'groupId']
    }
  },
  {
    name: 'swarm_switch_model',
    description: '【蜂群模式】热切换指定成员的 Provider 或模型（保留会话上下文，适合限流降级或升级强模型）。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        member: { type: 'string' },
        providerId: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] }
      },
      required: ['swarmId', 'member']
    }
  },
  {
    name: 'swarm_member_worktree',
    description: '【蜂群模式】对指定蜂群成员的 worktree 执行审查（diff）、合并回主分支（apply）或清理（cleanup）。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        member: { type: 'string' },
        action: { type: 'string', enum: ['diff', 'apply', 'cleanup'] },
        cleanup: { type: 'boolean', description: '仅 action=apply 时有效：合并后自动清理 worktree' },
        commitMessage: { type: 'string' }
      },
      required: ['swarmId', 'member', 'action']
    }
  },
  {
    name: 'swarm_control',
    description: '【蜂群模式】控制蜂群生命周期：暂停（pause）、恢复（resume）、终止某成员（kill_member）或彻底结束蜂群（stop）。',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'resume', 'stop', 'kill_member'] },
        member: { type: 'string', description: '仅 action=kill_member 时必填' }
      },
      required: ['swarmId', 'action']
    }
  }
];

function toolResult(payload, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
      }
    ],
    isError
  };
}

function sanitizeSwarmForOutput(swarm) {
  if (!swarm || typeof swarm !== 'object') return swarm;
  const members = {};
  for (const [k, m] of Object.entries(swarm.members || {})) {
    if (!m) continue;
    const { apiKeyOverride, ...safeMem } = m;
    members[k] = safeMem;
  }
  return { ...swarm, members };
}

function createMcpHandler({ runner = defaultRunner, swarmRunner = defaultSwarmRunner, storeLib = store, dataDir } = {}) {
  const resolvedDataDir = storeLib.resolveDataDir(dataDir);

  async function callTool(name, args = {}) {
    try {
      return await callToolInner(name, args);
    } catch (err) {
      return toolResult({ error: err?.message || String(err) }, true);
    }
  }

  async function callToolInner(name, args = {}) {
    if (name === 'open_swarm_list_providers') {
      return toolResult({ ...config.publicConfig(resolvedDataDir), monitorUrl: MONITOR_URL });
    }

    // ---- Subagent Mode ----
    if (name === 'worker_run_task') {
      const result = await runner.runTask({ ...args, dataDir: resolvedDataDir });
      return toolResult(result, result.status === 'failed');
    }

    if (name === 'worker_continue_session') {
      const sessionId = String(args.sessionId || '').trim();
      const feedback = String(args.feedback || '').trim();
      if (!sessionId) return toolResult({ error: 'sessionId 不能为空' }, true);
      if (!feedback) return toolResult({ error: 'feedback 不能为空' }, true);
      const result = await runner.runTask({ ...args, sessionId, task: feedback, dataDir: resolvedDataDir });
      return toolResult(result, result.status === 'failed');
    }

    if (name === 'worker_start_task') {
      const started = runner.startTask({ ...args, dataDir: resolvedDataDir });
      started.promise.catch((err) => {
        process.stderr.write(`[agy-open-swarm] background task ${started.taskId} error: ${err?.message}\n`);
      });
      return toolResult({
        taskId: started.taskId,
        providerId: started.providerId,
        model: started.model,
        family: started.family,
        status: started.status,
        queuePosition: started.queuePosition || 0,
        parentTaskId: started.parentTaskId || '',
        worktree: started.worktree,
        monitorUrl: MONITOR_URL
      });
    }

    if (name === 'worker_wait_tasks') {
      const res = await runner.waitTasks(resolvedDataDir, args);
      return toolResult(res);
    }

    if (name === 'worker_task_status') {
      const id = String(args.taskId || '').trim();
      if (id) {
        const task = storeLib.getTask(resolvedDataDir, id, { reconcile: true });
        if (!task) return toolResult({ error: `未找到任务 ${id}` }, true);
        if (args.includeLogs === true) {
          const tail = Math.min(60, Math.max(1, Number(args.logTail) || 15));
          return toolResult({ task, recentLogs: storeLib.readLogs(resolvedDataDir, id, { tail }) });
        }
        return toolResult({ task });
      }
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
      return toolResult({ tasks: storeLib.listTasks(resolvedDataDir, { limit, reconcile: true }) });
    }

    if (name === 'worker_cancel_task') {
      const id = String(args.taskId || '').trim();
      if (!id) return toolResult({ error: 'taskId 不能为空' }, true);
      const res = runner.cancelTask(resolvedDataDir, id);
      return toolResult(res, !res.ok);
    }

    if (name === 'worker_diff_worktree') {
      const id = String(args.taskId || '').trim();
      if (!id) return toolResult({ error: 'taskId 不能为空' }, true);
      const res = runner.diffWorktree(resolvedDataDir, id);
      return toolResult(res, !res.ok);
    }

    if (name === 'worker_apply_worktree') {
      const id = String(args.taskId || '').trim();
      if (!id) return toolResult({ error: 'taskId 不能为空' }, true);
      const res = runner.applyWorktree(resolvedDataDir, id, {
        cleanup: Boolean(args.cleanup),
        commitMessage: args.commitMessage
      });
      return toolResult(res, !res.ok);
    }

    if (name === 'worker_cleanup_worktree') {
      const id = String(args.taskId || '').trim();
      if (!id) return toolResult({ error: 'taskId 不能为空' }, true);
      const res = runner.cleanupWorktree(resolvedDataDir, id, { deleteBranch: args.deleteBranch !== false });
      return toolResult(res, !res.ok);
    }

    // ---- Swarm Mode ----
    if (name === 'swarm_create') {
      const swarm = swarmRunner.createSwarm({ ...args, dataDir: resolvedDataDir });
      return toolResult({ swarm, monitorUrl: MONITOR_URL });
    }

    if (name === 'swarm_add_member') {
      const { apiKey, baseUrl, ...safeArgs } = args || {};
      const res = swarmRunner.addMember({ ...safeArgs, dataDir: resolvedDataDir });
      const { apiKeyOverride, ...safeMember } = res.member || {};
      return toolResult({
        swarmId: res.swarm.swarmId,
        swarmStatus: res.swarm.status,
        memberCount: Object.keys(res.swarm.members || {}).length,
        progress: res.swarm.progress,
        member: safeMember,
        initialMessage: res.initialMessage,
        monitorUrl: MONITOR_URL
      });
    }

    if (name === 'swarm_post') {
      const swarmId = String(args.swarmId || '').trim();
      if (!swarmId) return toolResult({ error: 'swarmId 不能为空' }, true);
      const res = swarmRunner.postMessageToSwarm(resolvedDataDir, swarmId, {
        from: 'coordinator',
        to: args.to,
        channel: args.channel,
        text: args.text
      });
      return toolResult(res);
    }

    if (name === 'swarm_wait') {
      const swarmId = String(args.swarmId || '').trim();
      if (!swarmId) return toolResult({ error: 'swarmId 不能为空' }, true);
      const res = await swarmRunner.waitSwarm(resolvedDataDir, swarmId, args);
      return toolResult(res);
    }

    if (name === 'swarm_read_board') {
      const swarmId = String(args.swarmId || '').trim();
      if (!swarmId) return toolResult({ error: 'swarmId 不能为空' }, true);
      const messages = swarmStore.readBoard(resolvedDataDir, swarmId, args);
      return toolResult({ swarmId, count: messages.length, messages });
    }

    if (name === 'swarm_status') {
      const swarmId = String(args.swarmId || '').trim();
      if (swarmId) {
        const swarm = swarmStore.getSwarm(resolvedDataDir, swarmId);
        if (!swarm) return toolResult({ error: `未找到 Swarm: ${swarmId}` }, true);
        return toolResult({ swarm: sanitizeSwarmForOutput(swarm), monitorUrl: MONITOR_URL });
      }
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
      return toolResult({ swarms: swarmStore.listSwarms(resolvedDataDir, { limit }).map(sanitizeSwarmForOutput), monitorUrl: MONITOR_URL });
    }

    if (name === 'swarm_update_group') {
      const swarmId = String(args.swarmId || '').trim();
      const swarm = swarmRunner.updateGroup(resolvedDataDir, swarmId, args);
      return toolResult({ swarm });
    }

    if (name === 'swarm_switch_model') {
      const swarmId = String(args.swarmId || '').trim();
      const res = swarmRunner.switchMemberModel(resolvedDataDir, swarmId, args.member, args);
      return toolResult(res, !res.ok);
    }

    if (name === 'swarm_member_worktree') {
      const swarmId = String(args.swarmId || '').trim();
      const member = String(args.member || '').trim();
      const action = String(args.action || '').trim();
      if (action === 'diff') {
        const res = swarmRunner.diffMemberWorktree(resolvedDataDir, swarmId, member);
        return toolResult(res, !res.ok);
      }
      if (action === 'apply') {
        const res = swarmRunner.applyMemberWorktree(resolvedDataDir, swarmId, member, {
          cleanup: Boolean(args.cleanup),
          commitMessage: args.commitMessage
        });
        return toolResult(res, !res.ok);
      }
      if (action === 'cleanup') {
        const res = swarmRunner.cleanupMemberWorktree(resolvedDataDir, swarmId, member, { deleteBranch: true });
        return toolResult(res, !res.ok);
      }
      return toolResult({ error: `未知 action: ${action}` }, true);
    }

    if (name === 'swarm_control') {
      const swarmId = String(args.swarmId || '').trim();
      const action = String(args.action || '').trim();
      if (action === 'pause') {
        const res = swarmRunner.pauseSwarm(resolvedDataDir, swarmId);
        return toolResult(res, !res.ok);
      }
      if (action === 'resume') {
        const res = swarmRunner.resumeSwarm(resolvedDataDir, swarmId);
        return toolResult(res, !res.ok);
      }
      if (action === 'stop') {
        const res = swarmRunner.stopSwarm(resolvedDataDir, swarmId);
        return toolResult(res, !res.ok);
      }
      if (action === 'kill_member') {
        const res = swarmRunner.killMember(resolvedDataDir, swarmId, args.member);
        return toolResult(res, !res.ok);
      }
      return toolResult({ error: `未知 action: ${action}` }, true);
    }

    return toolResult({ error: `未知工具: ${name}` }, true);
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;

    try {
      if (method === 'initialize') {
        const protocolVersion = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
        return {
          jsonrpc: '2.0',
          id,
          result: { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO }
        };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
      if (method === 'tools/call') {
        const result = await callTool(params?.name, params?.arguments || {});
        return { jsonrpc: '2.0', id, result };
      }
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (err) {
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || 'Internal error' } };
    }
  }

  return { handleMessage, callTool, resolvedDataDir };
}

function startStdioServer(options = {}) {
  const handler = createMcpHandler(options);
  let buffer = '';
  const send = (obj) => {
    if (!obj) return;
    process.stdout.write(JSON.stringify(obj) + '\n');
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      handler.handleMessage(msg).then(send).catch((err) => {
        process.stderr.write(`[agy-open-swarm] unhandled error: ${err?.stack || err}\n`);
      });
    }
  });

  process.stdin.on('end', () => {
    setTimeout(() => process.exit(0), 50);
  });

  return handler;
}

if (require.main === module) {
  startStdioServer();
}

module.exports = { TOOLS, SERVER_INFO, MONITOR_URL, createMcpHandler, startStdioServer };
