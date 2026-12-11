# tau-freehand 设计

> 名字是工作名，定了再改。2026-12-05 起草并定稿（按草案里倾向的选项），同日实现第一版。

## 1. 要做什么

照 [microsoft/FreeHand](https://github.com/microsoft/FreeHand)（MIT，论文 arXiv 2612.02442）的理念做一个 TS 版 harness：
**给模型一个 shell、一份它自己能改的上下文、一行计量，其余都交给模型决定。**
循环、协议、会话不自己写，用 tau 的包；本仓库只放 FreeHand 那一层和一个极简的终端前端。

FreeHand 模型侧的五件事（从源码 `src/freehand/runtime/agent.py`、`prompt.md` 核实）和本项目的做法：

| # | FreeHand 的做法 | 本项目（第一版） |
|---|---|---|
| 1 | 系统提示词约 200 字，只描述运行环境，不给规矩和流程 | 照做，措辞自己写（`core/src/prompt.ts`）；末尾一行如实写机器环境（系统、`uname -sr`、node 版本）。连环境行约 310 词，比 FreeHand 长，多在图片格式、工具配对这些说明上，可以再压 |
| 2 | 只有一个 `bash(command, timeout_s?)`；超时 1–86400 秒由模型定，缺省 120；长任务模型自己 `nohup … &` | 照做（`core/src/bash-tool.ts`），同一批调用按顺序执行 |
| 3 | 完整输出写进 `log/outputs/t<轮>_c<序>.txt`，进上下文的部分超过 4 万字符掐中间并附文件路径 | 照做，边跑边写文件 |
| 4 | 上下文就是 `transcript.json`，模型用 bash 改；文件变了就采纳；API 拒收则退回上一份被接受的版本并告诉模型 | 照做，机制见 §4 |
| 5 | 每轮之后追加一行计量；自动压缩默认关 | 照做，见 §5；不给 tau 装压缩（tau P74 起压缩完全由外部的 `tau-ext-compaction` 控制），tau 就不会压缩，上下文溢出时也不会 |

## 2. 为什么不用现成的

FreeHand 发布两天内已有的 TS 相关项目（2026-12-04 查）：

- **dancvv/freehand-ts**：完整移植（核心、四家供应商、沙箱、终端界面、Electron 桌面端），但核心直接 import `node:fs`、`node:child_process`、`node:http`，只能跑在 Node 上。
- **xiyanzhou/pi-freehand**、**lizhian/pi-context-freehand**：pi 的扩展，跟着 pi 走。
- **dolphin278/freehand-ports**：套在 Claude Code、Codex、OpenCode 外面的脚本；这三家都做不到让模型改上下文。

本项目的不同点：原生 Windows（FreeHand 官方还不支持）；核心是纯 ES，可嵌入；以后能离开 Node（浏览器、QuickJS、小程序、RN 上唯一的执行工具换成 JS，第一版不做）。

## 3. 结构和对 tau 的依赖

```
packages/core   @yophon/tau-freehand-core  纯 ES（tsconfig 的 types 为空，碰不到 Node API）
  prompt.ts      系统提示词
  bash-tool.ts   唯一的工具，建在 tau 的 Shell 和 FileSystem 能力上
  transcript.ts  上下文文件：解析与校验、采纳编辑、退回、补齐工具调用配对
  meter.ts       计量
  harness.ts     openFreehand()：把以上接到 tau Agent 的一个扩展上
packages/cli    @yophon/tau-freehand-cli  Node：tfh 命令
  bash-shell.ts  只走 bash 的 Shell 实现（原因见下）
  run.ts         -p、--json、交互模式、会话
```

- 用到的 tau 包：`tau-kernel`（Agent 循环、中止）、`tau-host-node`（`NodeFileSystem`、找 Git Bash）、`tau-providers`（OpenAI 兼容 transport，和 `--api responses` 用的 Responses transport）、`tau-ext-retry`（请求失败后退避重跑；tau P76 起内核不重试，CLI 把它装在注册表最后）。**tau 一行没改。**
- **没有用 tau 的 `NodeShell`**：它在 Windows 上把"像 Windows 命令"的整条命令交给 cmd.exe，判定条件包括命令里出现盘符路径（`C:/…`）、`.bat`、`%VAR%`、`> nul`。本项目给模型的上下文文件路径正好是 `C:/…`，模型改上下文的命令会被送进 cmd，违背"只有 bash"。所以 CLI 自己实现了 `Shell`：Windows 上用 tau 找到的 Git Bash（`--noprofile --norc -c`，登录 shell 可能 cd 到 `$HOME`），Unix 上 `bash -lc`（同 FreeHand）；超时和中断杀整棵进程树。
- **依赖方式**：开发期用 `file:../../../tau/packages/*` 链接，Node 24 直接跑 tau 的 `src/*.ts`。对外发布前 tau 得先发新版到 npm（npm 上停在 0.2.0，接口对不上），**未定**。

## 4. 上下文文件

格式：`{ "items": [...] }`，每项是 tau 内部的消息（pi 格式），只允许 user、assistant、toolResult、custom 四种。和协议无关，换模型不用转换。

- **这份文件就是模型的上下文**：tau 的 `context` 事件在每次请求前触发、返回值就是实际发出的内容，本项目在这里把整份 transcript 交出去（tau 只保留开头的系统消息）。tau 自己的会话只在内存里，当原始记录。
- **写文件的时机**：每次请求前、每轮结束、每次运行结束。
- **采纳编辑**：文件内容和上次写的不同就采纳；改过的版本后面接上"上次写文件之后新增的消息"（本轮的回复和工具结果），并告诉模型 `loaded your edited transcript.json (6 -> 6 items, 2 newer kept after it)`。轮内（模型用 bash 改）在轮末采纳；轮间（人手改）在下次请求前采纳。
- **校验**：坏 JSON、不认识的角色、缺字段的图片等，整份不采纳，告诉模型原因，文件按当前版本重写。缺的次要字段（时间戳、assistant 的用量和模型标签等）自动补上。
- **补齐配对**：发出前检查每个工具调用后面都紧跟它的结果；多余的结果删掉，缺的补一条"没有结果"。
- **退回**：采纳编辑后的第一次请求如果报 HTTP 400/413/422，就退回上一份被接受的版本（后面接上编辑之后新增的消息），加一条说明，宿主再发一次请求（`takeRerun()` → `agent.resume()`）。网络错误、429、5xx 不算拒收，交给 tau 的重试。
- **说明怎么进上下文**：轮末产生的说明和计量一起挂在最后一个工具结果后面；请求前产生的（人手改、退回）作为一条 custom 消息（发出去是 user 消息）。

## 5. 计量

格式照 FreeHand：`[harness] turn N | context X / 窗口 tokens | total in A (cached B) out C | $D | E min elapsed`。窗口给了 `--context-window` 才显示，花费只有 tau 算出了价格才显示（tau 不内置价格）。

- 挂在每轮最后一个工具结果后面（避免多插一条 user 消息，有的 OpenAI 兼容端点会拒）。
- **和 FreeHand 的差别**：只回复、不调工具的那一轮后面不加计量（FreeHand 每轮都加）。
- 终端界面在每次模型调用后打印一行计量（只给人看，和进上下文的那行时间点不同）。

## 6. 第一版范围

**做了**：`tfh -p`（过程打到 stderr、最终回复打到 stdout；Ctrl+C 中止，退出码 130）、`--json`（每个事件一行）、朴素交互模式（流式输出；回复过程中敲的话作为插话进入当前轮；`/meter`、`/context`、`/exit`）、`-c` 续接本目录最近的会话、`--resume <id>`、`--api chat|responses`、`--thinking`、`--context-window`、`--bash-timeout`、`--no-meter`。

- 模型配置：`--model`/`--base-url`/`--api-key-env`，缺省读 `TFH_*`，再读 `TAU_*`。
- 会话放在 `~/.tau-freehand/sessions/<id>/`（`--home` 或 `TFH_HOME` 可改）：`transcript.json`、`.state/transcript.last_good.json`、`meta.json`（计量和计数）、`session.json`（目录、模型）、`log/outputs/`、`log/journal.jsonl`（编辑、退回、模型错误）。
- 命令的环境变量：继承本进程的，去掉模型 key 所在的变量，加上 `TFH_SESSION`（会话目录）。

**不做**：审批和权限（不给 Agent 传策略，tau P66 起这就是全部放行）；MCP、子代理、技能、记忆、LSP；自动压缩；TUI、网页、桌面端；没有 bash 时退回 PowerShell（直接报错退出）。

**还没做，FreeHand 有的**：交互模式下要求模型汇报进度的提示词（FreeHand 可选）；读取项目的 AGENTS.md；回合级撤销；HTML 导出。

## 7. 验证记录（2026-12-05）

**离线测试**（`npm test`，29 个，脚本化 transport，命令走真 bash）：bash 工具的输出、退出码、超时杀进程、超时参数越界、长输出截断、含盘符路径的命令仍走 bash；计量格式；上下文文件的解析校验和配对补齐；轮内编辑采纳、拒收退回并重跑、坏文件不采纳、轮间人手编辑采纳、续接；上下文溢出时 tau 不做压缩、这一轮以溢出错误结束（附对照组：装上压缩器时 tau 会压缩并重跑这一轮）；CLI 的参数、`-p` 输出分流、`--json`、`-c`、出错退出码、key 不进命令环境。`npm run check`（biome + 三套 tsc）干净。

**真模型**（Windows 11，Git Bash 5.3.15）：

| 模型和接口 | 任务 | 结果 |
|---|---|---|
| DeepSeek 官方接口，deepseek-flash，Chat Completions | 给 JS 小项目加 `wordCount` 和测试 | 4 次调用，约 11 秒，测试 6 个全过（另行复跑确认） |
| 同上 | 明确要求它把一段工具输出换成一行摘要 | 它用 node 改了 `transcript.json`（命令里带 `C:/…` 路径），harness 采纳，下一次请求被 API 接受 |
| gpt-6.2-astra，第三方 OpenAI 兼容网关，Responses | 加 `slugify` 和测试 | 3 次调用，约 16 秒，测试 3 个全过（另行复跑确认） |
| deepseek-flash，交互模式（管道输入） | 问一个算术题 | 回复流式打到 stdout，正常退出 |

- Responses 这条路计量里 cached 一直是 0：tau 的 Responses transport 不发 prompt cache key（它自己的注释里写了不做），长任务会贵一些。

**没验证**：真实 API 拒收改过的上下文之后的退回（只在脚本化测试里验证过）；真终端里 Ctrl+C 中断；模型往上下文里加图片来看图；Linux、macOS 上跑；和 WSL 里的 FreeHand 跑同样任务做对比。

## 8. 待定

1. 名字（现在是 `tau-freehand`，命令 `tfh`）。
2. GitHub 仓库公开还是私有、什么时候建。
3. 对外发布时怎么依赖 tau（§3）。
