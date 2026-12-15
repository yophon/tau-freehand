# tau-freehand（工作名）

照 [Microsoft FreeHand](https://github.com/microsoft/FreeHand) 的理念、建在 [tau](https://github.com/yophon/tau) 的包上的 coding agent harness：
给模型一个 bash、一份它自己能改的上下文文件、每轮一行计量，其余都交给模型决定。

> **已停止维护（2026-12-15）。** 让模型自己管理上下文的这套做法，已经做成 tau 的可选扩展：`@yophon/tau-ext-compaction` 的 `createEditableContext`（见 tau 的[内核导读](https://github.com/yophon/tau/blob/main/docs/kernel.md)「让模型改写整段工作历史」一节）。本仓库不再跟进 tau 的接口变化，代码保留作参考。
> *No longer maintained: the editable-context approach now lives in tau as an opt-in extension (`createEditableContext` in `@yophon/tau-ext-compaction`). This repository no longer follows tau's API and is kept for reference.*

设计、和 FreeHand 的差别、验证记录见 [docs/design.md](docs/design.md)。

> **非官方。** 这是独立实现，不属于 FreeHand，与 Microsoft 无关，也未经其认可。
> *Unofficial: an independent project, not part of FreeHand and not affiliated with or endorsed by Microsoft.*

> **没有沙箱，也没有审批**：模型的命令以你的身份运行，能碰到你能碰的一切。不信任的代码放进容器或虚拟机里跑。
> FreeHand 自己的结果是：这种做法要配前沿模型才划算，次一档的模型用传统 harness 反而更好。

## 准备

- Node 24（直接跑 TypeScript 源码，不用构建）
- bash：Windows 上装 Git for Windows（Git Bash）
- tau 的源码放在本仓库的同级目录 `../tau`（依赖用本地链接）

```bash
npm install
```

## 用法

```bash
node packages/cli/src/main.ts --help
```

在要干活的目录里运行（下面用 `tfh` 代指 `node <本仓库>/packages/cli/src/main.ts`）：

```bash
tfh                                  # 交互模式
tfh -c                               # 续接本目录最近的会话
tfh -p "fix the failing test"        # 单次任务：过程在 stderr，最终回复在 stdout
tfh -p "..." --json                  # 单次任务，每个事件一行 JSON
tfh --api responses --base-url https://… --api-key-env MY_KEY --model gpt-6.2-astra
```

模型配置缺省读 `TFH_MODEL` / `TFH_BASE_URL` / `TFH_API_KEY`，没有就读 tau 的 `TAU_*`。
会话在 `~/.tau-freehand/sessions/<id>/`，模型的上下文就是其中的 `transcript.json`。

## 开发

```bash
npm run check   # biome + 类型检查
npm test        # node:test
```

## 致谢

理念、单 bash 工具的约定、上下文文件和计量的设计来自 Microsoft FreeHand（MIT）。
