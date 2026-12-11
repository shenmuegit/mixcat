# Rust 项目快照入口

## 项目写入库

`mixcat_engine::store::ProjectStore` 为后续工作流执行器提供项目状态提交。`open(root)` 先取得与旧 TypeScript 实现共用的 `writer.sqlite` 排他事务，再读取已有项目状态。项目及祖先目录的删除围栏在打开、取得所有权和提交时检查。

调用 `current()` 读取可信状态，调用 `candidate()` 得到独立候选副本。`commit(candidate)` 先校验候选，然后在 SQLite 事务中用上次读到的原始 body 做条件更新。COMMIT 成功后才替换可信状态，数据库失败或 body 过期时保留原状态。`StoreError::Busy` 表示其他所有者仍持有项目，`StoreError::Stale` 表示磁盘版本已经变化。丢弃 store 会释放所有权。schema 1–3 的既有数据在持有所有权后迁入兼容的 schema 4。

macOS 的数据库路径检查通过文件元数据核对普通文件及链接数，避免额外打开并关闭已有 SQLite 连接正在使用的数据库和 SHM 文件，从而保留进程持有的 POSIX 锁。Windows 继续使用文件句柄核对链接数。[SQLite 的 POSIX 锁说明](https://sqlite.org/howtocorrupt.html#_posix_advisory_locks_canceled_by_a_separate_thread_doing_close_)

```rust,ignore
let mut store = mixcat_engine::store::ProjectStore::open(project_root)?;
let mut candidate = store.candidate();
candidate["project"]["name"] = serde_json::json!("更新后的项目");
store.commit(candidate)?;
```

以 `mixcat-engine --workbench <已有工作台目录>` 启动。工作台和登记项目沿用现有本地绝对目录及非 C 盘限制。程序从 `.runtime/client/projects.json` 读取项目登记，校验项目数据库和旁文件均为无链接的普通文件。重复读取主文件与 WAL 确认数据稳定后，将它们复制到所属项目的 `.mixcat/read-snapshots/` 临时目录，再用 SQLite 读取副本。SQLite 自行创建的 WAL/SHM 也位于副本目录，读取结束后清理。源文件变化导致两次内容不一致时重试，持续变化的项目列为待重试的不可用项目。schema 1–4 的历史缺省字段在内存中转换。

当前公开命令为 `snapshot`，命令回执通过 `inspectId` 查询。请求和结果沿用 `src/shared/types.ts` 中的 `CommandEnvelope`、`AppReply`、`CommandReceipt`。一次成功的快照请求会递增 revision，相同命令编号重试返回已受理的原结果。回执沿用原分派器的 120 秒、32 条已完成记录窗口。

启动方通过专属 stdout 管道接收一条 `ready` JSON，其中包含临时 loopback 地址和随机 256 位 token。启动方持有 token，在每次连接的请求中传入。服务验证 token 后才处理命令或返回项目内容。该步骤建立启动方到引擎的私有凭据交接，桌面重开时如何发现已有引擎由后续连接任务接入。

一条连接可连续发送多条换行分隔的 JSON 请求。断开连接后引擎和它的命令回执继续存在。当前入口最多保留 16 条活跃连接，读等待为 120 秒，写等待为 10 秒。请求的 `id` 用于关联响应，`envelope.id` 用于识别已受理的命令。

```json
{"token":"<ready 中的 token>","id":"request-1","envelope":{"id":"read-project","command":{"type":"snapshot","projectId":"<已有项目编号>"}}}
```

```json
{"token":"<ready 中的 token>","id":"request-2","inspectId":"read-project"}
```

`tests/project_snapshot.rs` 启动真实引擎进程，并用原 TypeScript `ProjectStore` 和 `WorkflowEngine` 生成期望结果。测试核对完整 AppReply、schema 1–3 的历史转换、不可用项目、历史消息、核对记录、断开重连和拒绝错误 token。fixture 和 Cargo 产物放入项目内的 `.runtime/`。
