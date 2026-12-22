---
name: agy-open-swarm
description: 通过 agy-open-swarm 插件接入任意 OpenAI 兼容 API 与多模型混编，自由切换「子代理模式（worker_*）」或「开放蜂群模式（swarm_*）」，由 Antigravity 统筹规划、异构选模、独立测试验收与 Worktree 安全合并。
---

# Open Swarm 双模编排与验收规范（v1.0.0）

## 1. 先查模型库，按需选模式
- 调用 `open_swarm_list_providers` 查看已配置的外部 API Provider 与模型列表，可为不同任务或不同蜂群成员自由指定 `providerId + model`（例如让强推理模型担任 `verifier`，让高速模型担任 `author`）。
- **子代理模式（`worker_*`）**：适合可清晰拆分文件的并行编码、批量重构、单测补全，主从可控、最省 Token。
- **蜂群模式（`swarm_*`）**：适合需要「编码 Author ↔ 只读审查 Verifier」多轮自主互搏返工、或按线程分组协作推进的复杂任务，全程在侧边栏实时呈现仿原生四视图（概览 / 消息板 / 成员 / 六边形蜂巢关系图与时间轴回放）。

## 2. 子代理模式标准闭环
1. 单任务用 `worker_run_task`；多任务并发写同一 Git 仓库时务必开 `worktree: true`，用 `worker_start_task` 派发并用 `worker_wait_tasks({ taskIds, mode: "all" | "any" })` 一次阻塞收口（严禁高频轮询 `worker_task_status`）。
2. 返回后调用 `worker_diff_worktree` 审查改动，在 worktree 内跑真实测试验证。
3. 有问题用 `worker_continue_session` 原上下文返工（上限 2~3 轮）；验收通过后用 `worker_apply_worktree({ taskId, cleanup: true })` 合并并清理。

## 3. 蜂群模式标准闭环
1. **建群与分线程**：调用 `swarm_create({ title, goal, cwd, coordinatorModel, groups, limits })`：
   - 建议传入当前主代理所使用的模型名到 `coordinatorModel`（例如 `"Gemini Neon"` / `"Claude Opus"`），看板中央的皇冠主宠会自动变身为对应模型家族的戴皇冠小宠；
   - 按模块划分 `groups`（看板中将自动呈现为「线程」卡片和外围六边形蜂巢）。
2. **异构加人**：调用 `swarm_add_member` 添加命名成员（如 `coder-api`、`coder-ui`、`verifier`），分别为每个成员挑选最合适的 `providerId`、`model`、`role`、`groupId` 和初始 `brief`。
   - `role: "author"` 默认启用独立 `git worktree` 隔离；
   - `role: "verifier"` 默认为只读模式，可通过内置 `read_member_diff` 审查他人 worktree 改动并在消息板 `@author` 指出具体缺陷。
3. **等待与干预**：调用 `swarm_wait({ swarmId, sinceSeq, waitFor: "all_idle" })` 等待蜂群推进或收敛；若触发轮数/乒乓熔断 `[stall]`，用 `swarm_read_board` 读板面，用 `swarm_post` 发指令纠偏，或用 `swarm_switch_model` 热切换卡壳成员的模型。
4. **最终验收与收口**：所有写成员的 worktree 必须由主代理通过 `swarm_member_worktree({ swarmId, member, action: "diff" | "apply" | "cleanup" })` 审查、测试并合并回主分支，最后发 `swarm_post({ swarmId, text: "[done] 全部验收合并完成" })` 收官。

## 4. 安全红线
- 默认 `allowShell: false`；严禁在 `task` / `brief` / `feedback` 中写入明文 API Key、密码或私钥。
- 严禁盲信外部模型自述，必须核对实际 diff 并跑测试。

## 5. 可视化看板跳转
需要查看蜂群六边形蜂巢关系图、像素小宠实时动效、时间轴回放、人工插话或配置多个 API Provider 时，在回复中提供侧栏链接：
`[Open Swarm 蜂群看板](sidecar://agy-open-swarm/monitor/ui.html)`
