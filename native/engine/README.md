# Rust 项目与原生节点执行

以 `mixcat-engine --workbench <已有工作台目录>` 独立启动，使用 `MIXCAT_CODEX` 指定 Codex 可执行文件，默认从系统 PATH 查找。执行普通文本节点时，优先使用工作台自身保存的账号，否则读取本机 Codex 登录。项目原生会话使用自己的 `.mixcat/codex`，登录凭据通过原生连接传递。

正式工作台会先查询当前目录的引擎，必要时启动同一安装目录的 `mixcat-engine --workbench <工作台绝对路径> --background`。桌面退出后引擎继续执行任务和定时计划。重新打开时先核对原进程身份，再读取任务状态。连接中断时，若命令已发出且结果未知，使用原命令编号查询回执，避免重复提交。

独立进程回归使用 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test discovery`，覆盖首次启动、失效记录恢复及桌面退出后的任务回读。

## 项目与会话管理

通过 `create_project` 指定项目名、现有目录和可选模板。新项目返回 `projectCreated: true`，重新打开已有项目时返回原编号和 `false`。工作台登记使用 `.runtime/client/projects.json`。节点、分组、条件边和布局编辑沿用原有版本检查，删除节点时归档原会话。演练项目用 `create_demo` 创建，`mode: "demo"` 在本地执行确定性演练。

`connect`、`catalog` 和 `read_history` 分别连接原生会话、读取能力目录、补齐已有线程的历史。历史读取中仍可处理暂停和停止。若新线程还没有可读历史，或读取期间项目发生更新，`historyPending` 为真，客户端可以重新查询。确认重置前需先结束未完成任务和待处理的请求。最新的重置回执按项目保留到本次进程结束，重复提交相同编号不会清除后续会话。

引擎从内置 JSON 读取模板定义、预排布局及协作工具声明，运行时无需 TypeScript Worker。用 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test business` 验证原版对照、项目重开、原生派发和回执。模板定义变更时可在项目内新建空白验证目录，用 `node --import tsx native/engine/tests/business-fixture.ts export <空白验证目录>` 生成模板候选，再核对项目定义、布局和文档。

## 任务、命令和更新

连接可以发送 `snapshot`、`start`、`send_message`、`pause`、`resume`、`pause_node`、`resume_node` 和 `stop`。写命令受理后通过 `inspectId` 获取当时的回执，使用 `snapshot` 或订阅读取后续执行状态。节点输入可以携带已导入本项目的附件和 `work_context` 关联。

`connect_account` 和 `login` 作用于整个工作台。取消时将原命令编号作为 `cancel_account_login.requestId`。使用 `configure_template` 或 `template_setup` 准备内置模板。所选技能和已启用的原生插件随节点输入发送，执行来源记录在任务中。信任项目 Hook 前，用户需查看其来源与命令，`trust_hooks` 再用此次提交的键和内容哈希核对当前原生目录。

待处理的原生请求见 `selected.requests`，`respond_native` 只接受原请求的 `requestKey` 和对应的回答。队列中带 `canSteer` 的用户消息可通过 `steer_node_message` 引导当前轮次。结果未知时先核对原生历史。`retry_task` 需要明确确认，并保留旧尝试。使用 `delete_project` 时传入列表中显示的完整 `confirmedRoot`。引擎先核对目录和未完成操作，再依据项目索引的提交状态恢复中断的删除。

以下请求分别用于发送消息和等待该项目的下一次更新。订阅携带上次收到的 generation 和 revision，返回完整 `AppUpdate`，十秒内无变化时返回 `null`。客户端可用最新版本继续等待。断开客户端连接只结束该连接的读取。原生执行中断且结果无法确认时，引擎将任务置为 `needs_reconciliation`，等待核对。

```json
{"token":"<ready 中的 token>","id":"request-3","envelope":{"id":"send-1","command":{"type":"send_message","projectId":"<项目编号>","nodeId":"<节点编号>","mode":"codex","input":[{"type":"text","text":"检查已有正文","text_elements":[]}]}}}
{"token":"<ready 中的 token>","id":"request-4","subscribe":true,"projectId":"<项目编号>","generation":1,"revision":2}
```

运行 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test workflow` 验证已有项目执行、控制、重连和原版重新读取。测试使用工作台内的临时项目、测试账号和受控 stdio 子进程。

## 条件边与节点消息

引擎为有条件边或授权工具的普通节点提供本机 Mixcat MCP 连接。出边名称按原有边编号与目标节点编号生成。写入时核对来源节点、Thread、Turn 和调用编号。消息、接收任务和双方历史在同一项目事务提交，提交成功才返回受理回执。同一发送节点重复使用相同请求编号和内容会得到原回执。接收方可在发送方结束前开始执行。同一节点的来信按顺序进入原会话，需要明确回复时在反向条件边上提供 `reply_to`。

按节点授权提供 `get_project_context`、`get_delivery`、`read_history`、`complete_task`、`update_workflow`、`request_review` 和 `get_review`。成果文件写入 `.mixcat/artifacts/<任务编号>.json`，执行结束以原生轮次的终态为准。可通过 `get_project_context` 的 `include_capabilities` 查询项目能力目录。发送附件时保留固定副本，提交核对后根据原始文件、已保存副本、工作项和指定评论验证材料。

运行 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test mcp_workflow`，用真实本机 HTTP 和受控 Codex 验证发送、重放、回复、成果保存、原版读取和引擎重启后的消息记录。

## 工作台关闭时的定时采集

引擎启动后打开工作台的 `.runtime/client/feed`，取得旧版使用的写入锁，恢复运行状态，检查已启用的每日和每周计划。随后每 30 秒复查到期时刻，使用采集已保存的 IANA 时区。漏跑时段合成一次补跑。运行、输入历史、到期回执和下次时刻在同一事务内提交。手动计划和暂停的计划不产生自动任务。

普通采集使用已保存的账号、目标、来源偏好和原采集会话。未登录时排队等待，未确认是否派发成功的运行进入 `needs_reconciliation`。同一采集顺序执行，全部采集合计最多两项活跃运行。原生会话通过 `save_feed_result` 保存成果，普通正文只进入历史。按保存的配置检查技能和原生插件。采集配置 Notion 目标后，派发前核对工作区身份，先保存本地成果。

信息流入口覆盖条目查询和维护、采集管理、计划、队列操作、历史、原生能力和 Notion。`get_feed_execution_comparison` 返回 `AppReply.feedExecutionComparison`，其他命令返回 `AppReply.feed`。订阅使用信息流自己的 generation 和 revision，收到完整 `FeedSnapshot` 后带上新版本再次等待。

```json
{"token":"<ready 中的 token>","id":"feed-read","envelope":{"id":"feed-command","command":{"type":"feed_snapshot"}}}
{"token":"<ready 中的 token>","id":"feed-next","subscribeFeed":true,"generation":1,"revision":1}
```

`cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test schedule --test feed_process` 分别验证时钟推进与事务、独立进程执行与成果读回。测试使用原版 TypeScript 写入计划，受控原生服务经本机 HTTP 提交成果。

## 项目写入库

`mixcat_engine::store::ProjectStore` 为工作流执行器提供项目状态提交。`open(root)` 先取得与旧 TypeScript 实现共用的 `writer.sqlite` 排他事务，再读取已有项目状态。项目及祖先目录的删除围栏在打开、取得所有权和提交时检查。

调用 `current()` 读取可信状态，调用 `candidate()` 得到独立候选副本。`commit(candidate)` 先校验候选，然后在 SQLite 事务中用上次读到的原始 body 做条件更新。COMMIT 成功后才替换可信状态，数据库失败或 body 过期时保留原状态。`StoreError::Busy` 表示其他所有者仍持有项目，`StoreError::Stale` 表示磁盘版本已经变化。丢弃 store 会释放所有权。schema 1–3 的既有数据在持有所有权后迁入兼容的 schema 4。

macOS 的数据库路径检查通过文件元数据核对普通文件及链接数，避免额外打开并关闭已有 SQLite 连接正在使用的数据库和 SHM 文件，从而保留进程持有的 POSIX 锁。Windows 继续使用文件句柄核对链接数。[SQLite 的 POSIX 锁说明](https://sqlite.org/howtocorrupt.html#_posix_advisory_locks_canceled_by_a_separate_thread_doing_close_)

```rust,ignore
let mut store = mixcat_engine::store::ProjectStore::open(project_root)?;
let mut candidate = store.candidate();
candidate["project"]["name"] = serde_json::json!("更新后的项目");
store.commit(candidate)?;
```

以 `mixcat-engine --workbench <已有工作台目录>` 启动。工作台和登记项目沿用现有本地绝对目录及非 C 盘限制。程序从 `.runtime/client/projects.json` 读取项目登记，校验项目数据库和旁文件均为无链接的普通文件。重复读取主文件与 WAL 确认数据稳定后，将它们复制到所属项目的 `.mixcat/read-snapshots/` 临时目录，再用 SQLite 读取副本。SQLite 自行创建的 WAL/SHM 也位于副本目录，读取结束后清理。源文件变化导致两次内容不一致时重试，持续变化的项目列为待重试的不可用项目。schema 1–4 的历史缺省字段在内存中转换。

请求和结果沿用 `src/shared/types.ts` 中的 `CommandEnvelope`、`AppReply`、`CommandReceipt`。切换项目及状态提交都会推进版本。回执沿用原分派器的 120 秒、32 条已完成记录窗口。在此窗口内以相同命令编号重试返回原结果。

启动方通过专属 stdout 管道接收一条 `ready` JSON，其中包含临时 loopback 地址和随机 256 位 token。启动方持有 token，在每次连接的请求中传入。服务验证 token 后才处理命令或返回项目内容。该步骤建立启动方到引擎的私有凭据交接，桌面重开时如何发现已有引擎由后续连接任务接入。

一条连接可连续发送多条换行分隔的 JSON 请求。断开连接后引擎和它的命令回执继续存在。当前入口最多保留 16 条活跃连接，读等待为 120 秒，写等待为 10 秒。请求的 `id` 用于关联响应，`envelope.id` 用于识别已受理的命令。

```json
{"token":"<ready 中的 token>","id":"request-1","envelope":{"id":"read-project","command":{"type":"snapshot","projectId":"<已有项目编号>"}}}
```

```json
{"token":"<ready 中的 token>","id":"request-2","inspectId":"read-project"}
```

`tests/project_snapshot.rs` 启动真实引擎进程，并用原 TypeScript `ProjectStore` 和 `WorkflowEngine` 生成期望结果。测试核对完整 AppReply、schema 1–3 的历史转换、不可用项目、历史消息、核对记录、断开重连和拒绝错误 token。fixture 和 Cargo 产物放入项目内的 `.runtime/`。

## 笔记、工作项和文档

`get_notes` 和 `update_note` 以工作台为单位读写笔记。项目的 `search_project_items`、`get_project_item` 和 `update_project_item` 同时供用户和获授权的节点使用。搜索和读取会扫描项目的 `docs` 目录。编辑文档时提交读取到的修订号与内容摘要。文件与项目状态之间的中断根据原有事务记录恢复。

画布和媒体沿用原桌面协议。向已认证的引擎连接发送带 `canvases` 或 `documentMedia` 字段的请求，值分别是 `CanvasCommand` 和 `DocumentMediaCommand`。项目文档的媒体目录由已登记项目编号确定。运行 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test content` 检查旧版创建、Rust 写入、重启和原版读回。

使用 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test feed_commands --test feed_process` 通过独立进程检查主动运行、插队、暂停队列、补齐历史、断线后主动核对以及桌面关闭期间的定时任务。原生响应使用运行和会话绑定的请求键。接收响应前后都核实采集与原生运行的关联。

## ComfyUI 工作区

`comfyWorkspace` 处理已选 ComfyUI 项目的版本、运行、反馈、画布布局和关闭。节点通过 Mixcat MCP 使用原有七项 ComfyUI 工具。读取项目上下文时返回可用连接、最近运行和运行环境状态。工作流文件在项目内捕获并校验，工作流修改与提交都要匹配上次读取的画布状态。相同请求复用已有回执，结果未知时先核对已保存的作业。

`comfyProviders` 仅用于供应商设置。Windows 使用 DPAPI，macOS 使用钥匙串保护本机加密密钥。旧版连接的 `configured` 为 `false` 时，用户需核对原地址和协议，在设置中输入原有 Key。`restore` 只为原连接增加本机密文，同时核对连接版本和凭据版本。旧桌面的密文仍保存在原字段，两个版本号继续关联已受理的任务。引擎会拒绝重复恢复与修改正在使用的连接。对话、运行摘要和通用命令回执不包含密钥。

原生宿主通过 `comfyConnect` 建立画布连接，通过 `subscribeComfy` 接收请求，使用 `comfyReply` 返回对应结果。原生队列和已受理提交用 `comfyGuest` 回到引擎。工作台重连会使旧连接的未完成画布请求失效。引擎继续管理已受理的供应商作业和成果文件。切换运行组合时使用独立的 `comfyMaintenance`，先核对项目状态、已有任务和已保存的工作流。当前内置 ComfyUI 运行清单适用于 Windows x64。

运行 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test comfy_process` 验证旧项目重开、节点工具、成果回读和删除条件。运行 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --bin mixcat-engine comfy_` 验证版本与回执、原生子进程、画布请求、运行恢复和供应商。测试使用本机受控服务与合成数据。
