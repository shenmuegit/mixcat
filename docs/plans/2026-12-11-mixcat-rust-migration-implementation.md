# Mixcat Rust 迁移实施计划

> 供实施时逐项勾选。可用 Superpowers 的 `executing-plans` 或 `subagent-driven-development` 执行。产品改动按仓库约定关联 Issue、测试、审查并交付。[仓库开发流程](../../AGENTS.md)

**目标**　在 Windows 和 macOS 上，以 Rust 桌面宿主替换 Electron，沿用现有 React + TypeScript 前端，把业务后台迁入独立运行的 Rust 引擎。

**架构**　每个平台的安装包同时交付客户端和引擎。客户端退出时，引擎继续执行已配置的任务和工作流。用户可以开关引擎的登录自启动，重新打开工作台时能看到已有任务的当前进度。

**技术与规格**　同一发行版的两个平台使用相同版本的 Chromium。优先验证 Tauri 3 + CEF，再决定正式桌面宿主。产品基线为 `187c46c`，规格提交为 `d4add96`。[迁移规格](../design/2026-12-11-mixcat-rust-migration-spec.md)

## 工作顺序与代码位置

先做任务 1 的宿主验证。任务 2–5 实现独立引擎，可以与宿主选型分别推进。任务 6 用正式工作台连通两端，任务 7 接入登录启动，任务 8 完成双平台交付。新增路径、接口名和提交顺序为实施安排，产品目标以规格为准。

| 工作面 | 迁移前入口 | 迁移后入口 |
| --- | --- | --- |
| 前端及桌面接口 | `src/renderer/main.tsx`、`src/renderer/App.tsx`、`src/shared/types.ts`、`src/desktop/preload.ts` | 沿用 React 入口与 `DesktopApi`，新增 `src/renderer/desktop-api.ts` 对接 Rust 宿主 |
| 桌面宿主 | `src/desktop/main.ts`、`src/desktop/panels.ts`、`src/desktop/comfy-host.ts` | `native/desktop/`（`mixcat-desktop`），负责窗口、现有网页面板、系统交互和引擎连接 |
| 业务引擎 | `src/core/worker.ts`、`src/core/engine.ts`、`src/core/commands.ts`、`src/core/feed-runtime.ts` | `native/engine/`（`mixcat-engine`），负责项目状态、工作流、会话和定时执行 |
| 构建与验证 | `scripts/build.mjs`、`scripts/start.mjs`、`scripts/dev.ps1`、`scripts/verify-desktop.mjs` | 两个 Rust 程序共用 `native/Cargo.toml` 工作区。沿用项目构建和启动入口，新增 `scripts/verify-rust-desktop.mjs` 验证真实宿主 |

实施每一批时，根据关联 Issue 从已核实的 `main` 建立工作分支，记录实现前后的测试结果。测试副本、临时目录、依赖缓存和 Cargo 构建产物按项目规则放在仓库内。下文的 Rust 测试目标、验证脚本和出包命令随所属任务建立。

## 重点回归

| 场景 | 到哪一步看结果 |
| --- | --- |
| 两个平台构建自同一发行版本，实际加载的 Chromium 可能不同 | 任务 1 读取运行库的完整版本，任务 8 从安装产物复核 |
| 客户端在一个原生会话执行途中退出 | 任务 3 核对同一次执行继续推进，任务 6 用真实桌面进程复验 |
| 工作台关闭期间到达既有计划的执行时间 | 任务 4 核对本次到期记录与结果 |
| 客户端重连时错过了后台更新 | 任务 6 核对界面显示的任务编号和最新进度 |
| 用户开启或关闭登录自启动 | 任务 7 核对系统登记，任务 8 在下一次系统登录后验证安装版的实际行为 |

## 实施进度

正式桌面入口使用 Tauri 3 + CEF。运行、构建及安装包通过同一 Rust 桌面宿主加载 React + TypeScript。使用同一个持续运行的 Rust 引擎，关闭再重开工作台，可以重新读取旧版创建的项目。[宿主选型与实测](https://github.com/shenmuegit/mixcat/issues/488#issuecomment-7617728021) · [工作台接入独立引擎](https://github.com/shenmuegit/mixcat/pull/492)

任务 2 的迁移清单已按公开入口逐项列出当前实现、测试及 Rust 去向。[77 项业务命令](https://github.com/shenmuegit/mixcat/issues/489#issuecomment-7617933377) · [18 项桌面接口与 21 个 IPC 名称](https://github.com/shenmuegit/mixcat/issues/489#issuecomment-7617934434)

任务 3 已接通普通文本节点的原生派发、暂停、继续、停止、历史保存与更新订阅。Windows 工作台实测在执行中正常退出，引擎收到受控结果并完成任务，重新打开后界面显示同一任务的结果。条件边、MCP 投递与回执已接入。本机真实 Codex 在空白项目按条件边发送一次消息，发送和接收任务均执行完成。受控会话另验证了显式回复、请求重放、重启恢复和旧版读取。附件、工作项、能力目录、工作流编辑等业务工具归入任务 5。[Codex 通信](https://github.com/shenmuegit/mixcat/pull/493) · [项目写入](https://github.com/shenmuegit/mixcat/pull/495) · [原生节点执行](https://github.com/shenmuegit/mixcat/pull/502) · [条件边协作](https://github.com/shenmuegit/mixcat/issues/503)

任务 4 已接通普通定时采集的到期受理、原生会话执行、结果保存和信息流订阅。Windows 实测在 12:26 到期，独立引擎于 12:26:14 启动采集，首次客户端查询为 12:26:36，12:26:41 保存了一条成果。技能、插件、Notion 和手动队列处理见任务 5。[定时采集](https://github.com/shenmuegit/mixcat/issues/504)

按当前 `AppCommand.type` 统计，Rust 引擎已接通 77 个命令入口。React 工作台通过 DesktopApi 转发这些命令，参数范围见下表。[命令定义](../../src/shared/types.ts) · [引擎分派](../../native/engine/src/commands.rs) · [工作台适配器](../../src/renderer/desktop-api.ts)

| 当前路径 | 命令 | 实际范围 |
|---|---|---|
| 引擎 | `snapshot`、`pause`、`pause_node`、`stop` | 已有项目快照和执行控制 |
| 引擎 | `start`、`send_message`、`resume`、`resume_node` | 普通 Codex 文本节点，工具范围见[引擎说明](../../native/engine/README.md) |
| 引擎 | `feed_snapshot`、`list_feed_runs`、`read_feed_history`、`list_feed_results`、`get_feed_entry` | 直接读回运行、历史与成果。工作台通过引擎订阅信息流更新 |
| 引擎 | `search_feed_entries`、`update_feed_entry`、`list_feed_collections`、`get_feed_collection`、`list_feed_failures`、`get_feed_execution_comparison` | 条目、采集、失败记录、执行时间对比 |
| 引擎 | `create_feed_collection`、`edit_feed_collection`、`delete_feed_collection`、`set_feed_schedule`、`pause_feed_schedule`、`resume_feed_schedule` | 创建和维护采集与计划 |
| 引擎 | `run_feed_collection`、`send_feed_message`、`stop_feed_run`、`cancel_feed_run`、`reconcile_feed_run`、`steer_feed_run`、`continue_feed_queue` | 手动运行、消息、控制、核对及继续 |
| 引擎 | `load_feed_native_history`、`feed_capabilities`、`respond_feed_native` | 原生会话记录、能力选择和交互 |
| 引擎 | `connect_feed_notion`、`read_feed_notion`、`search_feed_notion`、`list_feed_notion_pages`、`list_feed_notion_children`、`create_feed_notion_page`、`set_feed_notion_target` | Notion 接入、页面与写入目标 |
| 引擎 | `create_project`、`create_demo`、`rename_project`、`reset_workflow` | 创建与重开项目、演练项目、改名、确认后重置空闲会话 |
| 引擎 | `save_node`、`move_node`、`move_nodes`、`delete_node`、`save_group`、`delete_group`、`save_edge`、`save_edge_layout`、`delete_edge` | 节点、分组、布局、关联边及版本冲突 |
| 引擎 | `connect`、`catalog`、`read_history` | 项目原生会话、能力目录、历史补齐 |
| 引擎 | `save_review_policy`、`decide_review`、`withdraw_review`、`cancel_review_task` | 人工核对、附件和工作项材料摘要、回答续接 |
| 引擎 | `get_notes`、`update_note` | 笔记树、正文、关联、版本检查和重放 |
| 引擎 | `search_project_items`、`get_project_item`、`update_project_item` | 项目工作项和文档，含节点工具、评论、工作关联和文件恢复 |
| 引擎 | `connect_account`、`login`、`cancel_account_login` | 工作台账号、登录回执和取消，任务执行中禁止切换 |
| 引擎 | `configure_template`、`template_setup`、`trust_hooks` | 模板能力检查和准备、用户确认的项目 Hook、节点技能与原生插件派发 |
| 引擎 | `respond_native`、`steer_node_message`、`retry_task` | 当前项目原生请求、排队消息引导、核对后手动重试 |
| 引擎 | `delete_project` | 核对目录、未完成任务和原版删除记录后删除。ComfyUI 项目同时核对待恢复的编辑、未完成运行和供应商作业 |

[项目和会话管理](https://github.com/shenmuegit/mixcat/issues/507) 与[账号、交互和项目删除](https://github.com/shenmuegit/mixcat/issues/508) 的回归入口为 `business`、`controls`、`project_deletion`。[工作项、文档、笔记、画布及附件](https://github.com/shenmuegit/mixcat/issues/510) 的进程回归入口为 `content` 和 `business`。画布和文档媒体沿用 `DesktopApi` 的独立接口。[信息流命令](https://github.com/shenmuegit/mixcat/issues/512) 的回归入口为 `feed_commands`、`feed_process`、`schedule` 与旧版接口对照用例。[ComfyUI 业务](https://github.com/shenmuegit/mixcat/issues/515) 使用独立的 `comfyWorkspace`、`comfyProviders` 和节点工具，回归入口为 `comfy_process` 及 `comfy_` 模块。任务 6 接通[引擎自动发现和重连](https://github.com/shenmuegit/mixcat/issues/517)、[正式 React 工作台和原生视图](https://github.com/shenmuegit/mixcat/issues/518)。任务 7 在设置页接入[引擎登录自启动](https://github.com/shenmuegit/mixcat/issues/520)。任务 8 的[安装包和正式入口](https://github.com/shenmuegit/mixcat/issues/522)由同一套构建脚本生成，安装路径及验收方式见[安装与构建](../../README.md)。

## 1　验证候选桌面宿主

- [x] 在 `native/desktop/` 建立候选宿主及其 `tauri.conf.json`。用已有 Vite 配置构建 `src/renderer/main.tsx`，从同一份源码和依赖锁文件构建两个平台的 Release 宿主。用受控的初始快照和 `DesktopApi` 适配器打开现有工作台。先记录缺少桌面桥接时失败的界面断言，再接通适配器。
- [x] 新增 `scripts/verify-rust-desktop.mjs` 的 `frontend` 场景。在 Windows 和 macOS 上分别执行 `node scripts/verify-rust-desktop.mjs frontend`，检查工作流画布出现、现有编辑器能输入和回读正文、正常关闭后能重新打开。比对两个实际加载的 CEF 运行库的完整 Chromium 版本。macOS 用构建出的 `.app` 启动，以包含 CEF helper 的真实形态验证。[Tauri 的 CEF 构建说明](https://v3.tauri.app/develop/cef/)
- [x] 记录两端构建标识、运行库版本、交互结果和宿主退出结果，再作出选型决定。验证前的 Windows Release 原型已覆盖前端组件的渲染和编辑，本项补齐正式前端入口和 macOS 实跑。若候选宿主存在影响工作台使用的问题，记录具体操作和影响，保留现有正式启动入口，独立引擎任务可以继续。

## 2　让独立 Rust 引擎打开既有项目

- [x] 先在实施 Issue 中列出 `AppCommand`、`DesktopApi` 和桌面主进程注册的实际入口，标出每项现有实现、回归用例及 Rust 接手的位置。用当前实现生成包含一个项目、一条任务和一条历史记录的副本，取得原版 `snapshot` 结果。以 `src/core/store.ts`、`src/core/commands.ts`、`src/shared/types.ts` 为准写 `native/engine/tests/project_snapshot.rs`，先证实新引擎还不能返回该项目。
- [x] 在 `native/engine/src/main.rs` 建立可独立启动的引擎，在 `native/engine/src/project.rs` 和 `commands.rs` 接入现有项目登记、存储格式和命令处理。在 `native/engine/src/connection.rs` 提供当前本机用户可重连的入口，先打通 `command(CommandEnvelope) → AppReply` 和 `inspect(id) → CommandReceipt`。断开连接只释放该连接的资源。
- [x] 运行 `cargo test --manifest-path native/Cargo.toml -p mixcat-engine --test project_snapshot`。对比项目、任务、历史的标识和正文，用真实引擎进程完成一次断开和重新读取。新旧实现分时访问测试副本，沿用已有写入所有权。宿主选型通过后，先把候选宿主的项目快照接到这个入口，在现有 React 页面打开该项目。

## 3　迁移工作流、Codex 会话与节点协作

- [x] 在 `native/engine/tests/workflow.rs` 固定一条已有工作流的行为。由客户端发起任务，收到执行中状态后断开，再让原生会话返回结果。断言同一任务继续推进，重连可读到这一结果。以 `tests/workflow.test.ts`、`tests/native-conversation.test.ts` 和 `tests/mcp.test.ts` 中的既有行为为参照。
- [x] 分两批移植并分别提交。第一批将 `engine.ts`、`native-runtime.ts`、`codex.ts` 的启动、暂停、继续、停止及会话回包处理移入 `native/engine/src/workflow.rs` 和 `codex.rs`。第二批将条件边工具、MCP 投递及回执移入 `mcp.rs`。沿用既有任务、Thread、Turn 标识和未确认执行的恢复语义。引擎持有 Codex 子进程，并从任务 2 的连接上向订阅方发送现有 `AppUpdate`。
- [x] 每批先跑对应失败用例，再运行 `cargo test --manifest-path native/Cargo.toml -p mixcat-engine --test workflow`。检查已受理命令的回执、节点交接的接收记录，以及重新连接后原任务的进度。受控 Codex 回包用于可重复的回归。交付时再用配置好的原生会话核对实际接入。

## 4　让引擎在无工作台时执行定时任务

- [x] 依据 `src/core/feed-scheduler.ts`、`feed-runtime.ts`、`feed-store.ts` 和 `tests/feed-scheduler.test.ts` 建立 `native/engine/tests/schedule.rs`。准备已启用的计划，启动引擎并推进测试时钟。断言到期记录产生、重复检查同一时刻只受理一次，已暂停的计划保持暂停。
- [x] 在 `native/engine/src/feed.rs` 接入既有计划配置、账户恢复、定时计算、任务执行、结果保存及 `FeedSnapshot` 订阅。由引擎的启动入口装载计划并启动调度，沿用当前时区及恢复规则。执行 `cargo test --manifest-path native/Cargo.toml -p mixcat-engine --test schedule`，核对运行编号、计划时刻和保存的结果。
- [x] 单独启动引擎，保持工作台关闭，让一项已配置计划实际到期，随后通过正常命令接口读取其结果。以这项行为完成本批提交。

## 5　按现有功能补齐业务后台

每批先从原版公开入口捕获一项成功和一项已有失败行为，再从 Rust 入口运行相同请求、对比回执和重开后的数据。下面三批可分别审查、提交。

| 批次 | 对照现有实现 | 交付与验证 |
| --- | --- | --- |
| 项目与会话管理 | `src/core/account.ts`、`project-items.ts`、`project-reset.ts`、`template-setup.ts`、`reviews.ts` | 补齐账户、项目管理、模板和人工核对命令。用既有项目从打开、派发到读取历史走一遍，对照 `tests/project-management.test.ts`、`tests/human-review-workflow.test.ts` |
| 文档、笔记和画布 | `src/core/project-documents.ts`、`document-media.ts`、`notes.ts`、`canvases.ts` | 由 Rust 接手现有文件和数据库读写，包括目前直接由 Electron 主进程调用的画布和媒体接口。用相同命令保存和重开，核对正文、画布和附件引用 |
| 信息流与 ComfyUI 业务 | `src/core/feed*.ts`、`src/core/comfy*.ts`、`src/desktop/comfy-host.ts` | 补齐既有信息流命令和 ComfyUI 业务。把已受理作业的管理和结果保存与网页视图分开。按现有支持范围验证一次提交、查询和结果回读，对照 `tests/feed-runtime.test.ts`、`tests/comfy-runs.test.ts` |

- [x] 逐批在 Rust 引擎增加处理及 `native/engine/tests/business.rs` 的回归用例。每完成一批，在任务 2 的清单上关联从新入口得到的结果。特别核对原先绕过 Worker、直接由 Electron 主进程处理的接口。
- [x] 运行 `cargo test --manifest-path native/Cargo.toml -p mixcat-engine --test business`。比较用户能读到的结果和错误，核实已有项目能从 Rust 引擎打开和继续工作。

## 6　接入正式 React 工作台，验证退出和重连

- [x] 在任务 1 的宿主选型确定后，用 `src/renderer/desktop-api.ts` 替代验证适配器，在 React 挂载前提供 `window.mixcat`。以 `src/desktop/preload.ts` 和 `DesktopApi` 为对照，从真实宿主实现命令、命令状态查询、快照订阅和现有桌面能力。文件选择、托盘、网页面板和 ComfyUI 页面交互归桌面侧，任务及调度归引擎侧。
- [x] 在 `native/desktop/src/engine_connection.rs` 接通引擎的其余接口。工作台打开时连接运行中的引擎，需要时启动引擎。关闭客户端时解除订阅并释放桌面资源。重连时先订阅并暂存到达的更新，再读取快照，用 `src/shared/snapshots.ts` 的 `mergeUpdate` 按版本合并。遇到缺失的更新就重新读取该项目状态。
- [x] 扩展 `node scripts/verify-rust-desktop.mjs lifecycle`。从 React 工作台启动一条实际工作流，记录任务和引擎进程标识。在执行中退出桌面宿主，观察后台继续处理，重新打开后在页面核对同一任务的最新进度。另一项定时计划在窗口关闭期间到期，重新打开后核对引擎保存的同一条运行记录。两端通过后提交正式桥接。

## 7　接入当前用户的登录自启动

- [x] 在 `native/desktop/tests/autostart.rs` 建立启用、停用、登记失败三个用例。在现有设置页 `src/renderer/App.tsx` 增加引擎登录自启动开关。在 `src/shared/types.ts` 的 `DesktopApi` 中约定读取和设置接口 `getEngineAutostart(): Promise<boolean>`、`setEngineAutostart(enabled: boolean): Promise<boolean>`，返回系统实际生效的值。
- [x] 在 `native/desktop/src/autostart.rs` 为两个平台接通当前用户的登录启动设置。注册目标是已安装的引擎。登录入口与桌面启动入口使用同一工作区位置，使引擎从系统登录环境启动时能找到已有配置、项目和计划。设置失败时展示真实结果，重新打开设置能读回系统状态。
- [x] 运行 `cargo test --manifest-path native/Cargo.toml -p mixcat-desktop --test autostart`，核对系统登记的可执行路径、关闭后的注销结果和设置页回读。提交开关及平台适配。真实系统登录由任务 8 使用已安装的版本验收。

## 8　同包交付，切换正式入口

- [x] 在 `package.json` 接入 `npm run package:desktop`。Windows 生成 NSIS 安装程序，macOS 生成 DMG。每个平台用一个安装包交付桌面程序、独立引擎、选定版本的 Chromium 及前端资源。[双平台检查](../../.github/workflows/tauri-workbench.yml)从新安装目录启动任务 6 的工作台，核对任务进度，并在 `installation.json` 记录桌面程序、引擎路径及 Chromium 版本。两端出包和实测结论以 [#522](https://github.com/shenmuegit/mixcat/issues/522) 对应提交的检查结果为准。
- [ ] 在两个平台分别验证真实用户登录。开启引擎自启动，退出并重新登录系统，保持工作台关闭直至已配置的任务到期，再打开工作台核对执行结果。关闭自启动，再次登录，确认引擎未随登录启动，随后手动打开工作台验证正常连接。
- [x] 将现有桌面验收脚本接到新宿主，更新 `scripts/dev.ps1`、`scripts/build.mjs`、`scripts/start.mjs`、ComfyUI 维护入口、`package.json` 和锁文件，移除正式运行和打包链中的 Electron 和旧业务 Worker。执行 `npm run typecheck`、`npm test`、`cargo test --manifest-path native/Cargo.toml --workspace`、`npm run build`，重新出包并从最终安装产物复验。
- [x] 用现有项目的副本演练新版本读写与原版重开。Windows 安装版引擎读入并改名后，原 TypeScript 读取器核对了同一组 7 个节点、11 条边和更新的项目名称。原数据库摘要一致。

切换时，安全暂停或完成正在执行的工作，再交接数据写入权。若需回切，先停止候选写入方，核对并保存切换后已受理的任务与新增记录。按仓库流程从最终合并提交构建、重启实际客户端，核对进程路径、启动时间、`desktop ready` 日志和工作台显示的进度。

安装版的 `lifecycle` 验证从工作台发送消息后退出，核对同一引擎执行工作流和到期采集。`background` 验证只启动引擎，待数据库已有定时成果后才首次打开工作台，核对进程与成果编号。Windows 两项均已通过。真实用户重新登录仍需在两个系统上分别核实。
