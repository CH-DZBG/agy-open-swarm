# 🐝 `agy-open-swarm`

> **Zero-dependency Multi-Model Subagent & Open Swarm plugin for Google Antigravity.**  
> 零依赖、开放多模型双模（**子代理 Subagent** + **开放蜂群 Open Swarm**）Antigravity 插件：接入任意 OpenAI 兼容 API（DeepSeek、OpenAI、OpenRouter、OpenCode Go、Google Gemini OpenAI 兼容端点、SiliconFlow、本地 Ollama/vLLM 等），自带 **Git Worktree 并发隔离合并**、**死循环硬熔断** 与 **四视图六边形蜂巢 + 动态像素小宠看板**。

![Zero Dependencies](https://img.shields.io/badge/dependencies-0-84cc16)
![Node.js](https://img.shields.io/badge/node-%3E%3D18-38bdf8)
![License](https://img.shields.io/badge/license-MIT-a78bfa)

---

## 💡 开发动机

> **手里的 OpenCode Go 躺着大量“大肥鱼”额度花不完，而 Antigravity 原生 `/swarm` 跑几轮额度就不够用了……**

原生 `/swarm` 固然香，但锁死平台内置受管模型，并发一开额度肉眼可见地蒸发。于是就有了 `agy-open-swarm`：
- 让 **Antigravity 原生旗舰** 稳坐蜂巢正中当 **👑 皇冠协调者**（专心做架构规划、任务切分、Diff 终审与合并）；
- 把真正暴吃 Token 的**并行编码、单测编写、多路交叉审计**全甩给你的 **OpenCode Go / DeepSeek / OpenRouter / 本地 Ollama** 等任意 OpenAI 兼容 API，彻底实现「主平台省额度 + 外部大肥鱼火力全开」！

---

## ✨ 核心特性

- **🔌 接入任意 OpenAI 兼容 API & 异构模型混编**
  - 内置多 Provider 模型库（OpenCode Go、DeepSeek 官方、OpenAI、OpenRouter、SiliconFlow、Google Gemini OpenAI 兼容、本地 Ollama 免 Key 及任意自定义中转站）。
  - 支持测通连通性、一键拉取 `/models`、手动添加自定义模型 ID。
  - **按角色混编**：同一个蜂群里可让不同 Worker 运行不同渠道与模型（例如强推理模型当 `verifier`，高性价比模型当 `author`）。
- **⚡ 双运行模式自由切换**
  - **Subagent 子代理模式（`worker_*`）**：主从并发排队 + Git Worktree 隔离 + 批量阻塞收口（`worker_wait_tasks`）+ Diff 审阅与一键合并回滚。
  - **Open Swarm 开放蜂群模式（`swarm_*`）**：共享消息板（`board.jsonl`）、线程分组（`groups`）、休眠-唤醒状态机、只读 `verifier` 跨成员 `read_member_diff` 审查、热切模型、人工插话指挥、以及 **总轮数 / 单成员轮数 / 乒乓死循环硬熔断**。
- **🎨 仿原生 Swarm 四视图看板 + 原创动态像素小宠引擎**
  - 完整提供 **概览（Overview）** / **消息板（Board）** / **成员（Members）** / **关系图（六边形蜂巢 + 提及图 + 1×/2×/4× 时间轴回放）**。
  - 纯原生 Canvas 离散帧像素精灵（`pixel_sprites.js`），**自动按模型匹配像素小宠**，并随任务状态实时变形：

| 模型家族 | 像素形象 | 干活中 | 等待/休眠 | 完成任务 | 失败/熔断 |
|---|---|---|---|---|---|
| **主导协调者** | 👑 随主导模型变形的皇冠主宠 | 活跃帧 + 皇冠闪光 | 闭眼呼吸 + `zZ` | 雀跃蹦跳 + 彩花 | 旋转圈圈眼 `@_@` |
| **DeepSeek** | 🐳 蓝色像素小鲸鱼 | 摆尾喷水花 | 闭眼吐 `zZ` | 跃起笑眼 + 彩花 | 旋转圈圈眼 `@_@` |
| **GPT / OpenAI** | 🐉 银白像素小龙 | 摇尾吐星火 | 蜷伏吐 `zZ` | 昂首蹦跳 + 彩花 | 旋转圈圈眼 `@_@` |
| **Claude** | 🦀 暖橘方脸小怪 | 挥臂敲代码 | 眯眼吐 `zZ` | 欢呼雀跃 + 彩花 | 旋转圈圈眼 `@_@` |
| **Gemini** | 🐱 淡紫双耳小猫 | 甩尾轻跃 | 趴伏吐 `zZ` | 翘尾蹦跳 + 彩花 | 旋转圈圈眼 `@_@` |
| **其他 / 未识别模型** | 🐝 多色荧光小蜜蜂 | 双帧扑翼 | 收翼吐 `zZ` | 轻盈雀跃 + 彩花 | 旋转圈圈眼 `@_@` |

*(看板右上角支持随时在「模型小宠」与「经典全员像素蜜蜂」之间一键切换。)*

- **🎀 Gemini 娘 6 套状态联动动画（可一键开关）**
  - 内置 6 套 64×64 真彩 8 帧像素动画（微笑打招呼 / 举杯干杯 / 歪头思索 / 傲娇挑衅 / 脸红惊慌 / 黑化凝视），后端原生 `zlib` 零依赖按需解码，支持 **高清真彩像素** 与 **荧光绿 CRT (Matrix)** 两种画风。
  - 常驻右下角透明背景，顶栏与设置页一键开关（关闭后零渲染开销）；在空白区点击她即在她左侧弹出固定霓虹对话气泡与 Gemini 经典彩蛋语录。

---

## 📸 看板预览

> 提示：发到 GitHub 前，可将你的看板截图放入 `docs/images/` 目录并取消下方注释：
> ```markdown
> ![Swarm Members](docs/images/members.png)
> ![Hexagon Honeycomb Graph](docs/images/honeycomb.png)
> ```

---

## 🚀 3 步快速开始

### 1. 克隆并安装到 Antigravity 插件目录

```bash
git clone https://github.com/<your-username>/agy-open-swarm.git
cd agy-open-swarm
node setup.cjs
```

*(Windows 用户也可直接双击 `install.bat`，macOS / Linux 运行 `./install.sh`。)*

### 2. 在 Antigravity 中启用插件并配置 API

1. 在 Antigravity 的 **Customizations → Plugins** 中启用 **`agy-open-swarm`**；
2. 打开侧边栏 **`Open Swarm 蜂群看板`**（`sidecar://agy-open-swarm/monitor/ui.html`）；
3. 切到 **`模型库 Providers`**，套用预设或填入任意 OpenAI 兼容 `Base URL` 与 `API Key`（本地 Ollama 免 Key），点击 **测通** 并保存；
4. 点击右上角 **✨ 演示蜂群** 即可立即体验四视图、六边形蜂巢回放与像素小宠动效！

### 3. 在对话中直接调度双模式

- **子代理模式**：*“把当前需求拆成 3 个互不冲突的模块，用 `worker_start_task` 开 worktree 并发交给外部模型实现，完成后审 diff 并合并。”*
- **蜂群模式**：*“用 `swarm_create` 开一个多模型蜂群：让 DeepSeek 写核心模块、GPT 写接口层、Claude 当只读 verifier 交叉审查，完成后我来验收合并。”*

---

## 🧭 双模式对比

| 维度 | Subagent 子代理模式 (`worker_*`) | Open Swarm 开放蜂群模式 (`swarm_*`) |
|---|---|---|
| **适用场景** | 拆分清晰的独立文件并行编码、单测、批量重构 | 编码 ↔ 审查多轮自主互搏、多模块协同与交叉验证 |
| **协作拓扑** | 星型主从（Antigravity 主控统一收口） | 共享消息板 + 线程分组 + `@mention` 休眠唤醒 |
| **隔离与合并** | 独立 `git worktree`，冲突自动回滚 | 写入型成员独立 `worktree`，只读 `verifier` 审 diff，主控统一合并 |
| **成本控制** | 极低，按次计费 | 内置 `maxTotalTurns`、`maxMemberTurns` 与乒乓无改动熔断 |

---

## 🛠️ 常用命令

```bash
# 运行全套单元测试（多 Provider / Worktree / 蜂群互搏 / 熔断 / 安全回归）
npm test

# 安装到 ~/.gemini/config/plugins/agy-open-swarm
npm run install-plugin

# 检查安装完整性
npm run check

# 卸载插件
npm run uninstall-plugin
```

---

## 🛡️ 安全与免责声明

- 所有工具调用均在工作目录沙箱内运行：防护路径穿越、悬空符号链接逃逸、`.git` 目录写保护与大文件 OOM 防护；默认 `allowShell: false`，只读 `verifier` 强制拦截写文件与终端命令。
- 配置文件以 `0o600` 权限落盘，API Key 在 MCP 返回与日志输出中均自动脱敏。
- 本项目为**非官方开源社区插件**，与 Google Antigravity、DeepSeek、OpenAI、Anthropic 等无隶属关系；看板内置的 Gemini 娘 6 套像素表情包形象源自 **zipzippipe** 的 Gemini 娘创作，特此致谢；其余像素蜜蜂、四大厂小宠与蜂巢看板均为纯代码原创绘制。
- **PS**：像素小宠与交互动画设计参考了 **梵·醺儿** 的作品，在此一并致谢！
