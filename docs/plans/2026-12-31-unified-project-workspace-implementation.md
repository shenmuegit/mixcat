# 单屏会话与 Issue 驱动项目工作区 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 彻底移除普通项目的节点连线工作流模式、多节点模板与历史兼容层，重构为以 `.mixcat/state/project.sqlite`（`sessions` / `sessionId`）为底座、复用左侧主抽屉的一屏会话与 Issue 驱动项目工作区（方案 B1）。

**Architecture:** 按工程路径 2 自底向上分 7 个可独立验证的任务推进：先在 `mixcat-engine` 库与存储层落地 `project.sqlite`（`schema_version = 1`）与旧 `.mixcat/` 安全自动清理；再将引擎执行循环、单会话控制（`pause_session` / `resume_session` / `stop_session` / `reset_sessions`）、1:1 原子 Issue 会话绑定、双模式单会话人工核对与裁剪后的 `SESSION_TOOLS` MCP 网关贯通；随后同步 `mixcat-desktop` 命令白名单与面板绑定，重构 TypeScript 共享契约、单会话 `SessionPane` 及 B1 两态左侧抽屉与 Issue 执行工作区，最后更新真实 CEF 端到端验收脚本并重启正式客户端交付。

**Tech Stack:** Rust (`rusqlite`, `serde_json`, `tauri` with CEF / Chromium 154), TypeScript 5, React 19, Vite 8, Node.js 24 native test runner (`node --import tsx --test`).

**Spec:** `docs/design/2026-12-31-unified-project-workspace-design.md`

## Global Constraints

- **仓库交付流程（`AGENTS.md`）**：修改任何产品代码前必须先在 `shenmuegit/mixcat` 创建关联 GitHub Issue（标签 `enhancement`、`ready-for-agent`），从 `main` 切出 `codex/issue-<编号>-unified-project-workspace` 工作分支开发；PR 合并后从最终 `main` 重新构建并安全重启真实 Mixcat 客户端。
- **全局单一激活 Agent**：严格保持同一时刻仅一个激活 Agent（`codex` 或 `antigravity`）；项目存在未完成任务或待处理人工核对时禁止切换全局运行时。
- **存储与历史清理安全红线**：新项目状态固定存储于 `.mixcat/state/project.sqlite`（`schema_version = 1`）。发现旧版 `.mixcat/state/workflow.sqlite` 时仅清理 `.mixcat/` 内部旧工作流运行时子项（`workflow.sqlite*`、`read-snapshots/`、`attachments/`、`items/`），**严禁删除或改动 `.mixcat/` 以外的任何源码、`.git` 或真实 Markdown 文件，且必须保留 `.mixcat/canvases/` 与 `.mixcat/comfy/`**。
- **ComfyUI 独立生图边界**：普通新建项目 UI 仅保留「项目名称 + 项目目录」（零模板选择）；底层 `create_project` IPC 保留可选 `template?: 'comfyui'`，旧 ComfyUI 项目清理重建时必须保留原 `project.id` 与 `template: "comfyui"` 并初始化 `comfy-assistant`（`kind: "comfy"`）。
- **命名与无双轨兼容约束**：全面使用 `sessions` / `sessionId` / `nativeThreadId`，移除 `nodes` / `nodeId`、`edges`、`groups`、`handoffs`、`messages`、`reviewPolicy`、`todo` / `legacyTodoType` / `primary_todo_id`；保留 `@xyflow/react` 供 `Notes.tsx` 脑图使用，仅从项目工作台及 `package.json` 移除 `@xyflow/system` 与工作流画布代码。
- **代码维护规范**：所有新建/修改源文件保持高内聚（单文件不超过 800 行软上限），Windows 与 macOS 路径均通过 `check_root` / `check_path` 拒绝 `C:\` 项目数据（开发脚本约束）与任何符号链接/重解析点。

## Review Focus

1. **并发触发同一未启动 Issue 的首条消息（1:1 唯一性竞态）**：连续两次对同一未绑定会话的 `issueId` 发送 `send_message` 或 `start` 时，引擎不得创建两个 `primaryIssueId === issueId` 的重复会话，第二次请求必须复用同一会话并按队列顺序入队（已在 Task 2 测试中固定）。
2. **旧 `.mixcat/` 目录清理时的资产保护与 ComfyUI 身份连续性**：包含 `.git/`、嵌套 `.md` 文档、`.mixcat/canvases/`、`.mixcat/comfy/state.sqlite` 及旧 `.mixcat/state/workflow.sqlite` 的项目在升级清理后，源码/Markdown/画布/Comfy 数据库字节级完好，且 ComfyUI 项目保留原 `project.id` 不触发 `"Comfy 存储属于其他项目。"`（已在 Task 1 测试中固定）。
3. **单会话 `stop_session` 对同项目并发会话的隔离性**：项目内同时运行一个临时会话与一个 Issue 会话时，对临时会话执行 `stop_session` 仅取消该会话的在途/排队任务与挂起请求，兄弟 Issue 会话必须继续正常运行（已在 Task 2 测试中固定）。
4. **运行中会话删除保护与 Issue 会话清理语义**：对处于 `running` / `starting` / `waiting_review` 的会话调用 `delete_session`（或归档其绑定的正在执行的 Issue）必须明确报错拦截；删除空闲的 `kind: 'issue'` 会话仅清理该会话及其历史记录，保留 Issue 工作项本身以便后续重新发起新执行会话（已在 Task 2 与 Task 5 测试中固定）。
5. **Issue 执行顶栏切换结束态（`done` / `canceled`）或重开时的子项校验与草稿保护**：在 Issue 执行视图顶栏将包含未完成子 Issue 的父项切为 `done`，或未填处理说明直接提交时，必须通过内联原因浮层拦截并提示错误，且不得丢失底部聊天输入框中未发送的消息草稿（已在 Task 6 测试中固定）。

---

## File Structure

### 新建文件
- `native/engine/src/legacy_cleanup.rs`：检测旧 `.mixcat/state/workflow.sqlite`，安全清理旧工作流运行时文件（保护 `.mixcat/canvases`、`.mixcat/comfy` 与外部用户文件），提取旧项目 `name` 及可选 ComfyUI `(id, template)` 元数据以无感重建 `project.sqlite`。
- `native/engine/src/session_model.rs`：替代原 `graph.rs` 中 1600+ 行的工作流图拓扑逻辑，聚焦 `SessionDefinition`（`chat | issue | comfy`）校验、1:1 `primaryIssueId` 唯一性约束、`save_session` / `delete_session` / `ensure_issue_session` 状态变换。
- `src/renderer/SessionSettings.tsx`（替代 `NodeSettings.tsx`）：单会话名称、补充指令、模型、推理强度、技能与插件表单。
- `src/renderer/SessionPanels.tsx`（替代 `NodePanels.tsx`）：基于 `sessionId` 的右侧内嵌浏览器/文件工作面板。
- `src/renderer/ProjectSidebarNav.tsx`：方案 B1 打开项目后的左侧主抽屉内容（项目切换/操作菜单、可选 `ComfyUI 画布`、`Issue 总表` / `文档库`、`临时会话` 列表、`Issue 任务树`）。
- `src/renderer/IssueSessionWorkspace.tsx`：选中具体 Issue 时的主工作区（顶部固定 Issue 状态/优先级/内联处理说明浮层/验收摘要条 + 右侧可展开 Issue 详情与讨论分栏 + 下方惰性绑定 `SessionPane`）。
- `tests/project-workspace-renderer.test.ts`：覆盖 B1 两态侧边栏、新建无模板项目、临时会话增删、Issue 惰性会话启动、顶栏状态内联处理说明及总表「进入执行会话」跳转的渲染测试。

### 修改的核心文件
- `native/engine/src/{lib.rs,main.rs,state.rs,store.rs,storage.rs,project.rs}`：切换至 `.mixcat/state/project.sqlite`（`schema_version = 1`），校验 `sessions` 新结构，接入 `legacy_cleanup`。
- `native/engine/src/{items.rs,items/mutations.rs,documents.rs}`：移除 `todo` / `legacyTodoType` / `primary_todo_id`，收敛 `ownerId` 为 `null | "user" | "agent"`。
- `native/engine/src/{workflow.rs,workflow_state.rs,workflow_state/controls.rs,reviews.rs,mcp.rs,mcp_reads.rs,delivery.rs,attachments.rs,commands.rs,session_queries.rs}`：全面迁移到 `sessionId` / `nativeThreadId`，实现 `stop_session`、`pause_session`、`resume_session`、`reset_sessions`、`issueId` 自动建会话、双模式无检查点 `HumanReviews`（`kind: "review" | "question"`, `reviewKey`）与精简 `SESSION_TOOLS` MCP 目录。
- `native/desktop/command-fields.json` 及 `native/desktop/src/{workbench_protocol.rs,engine_connection.rs,panels.rs,panels/model.rs,panels/files.rs,panels/native.rs,panels/media_server.rs,maintenance/model.rs,maintenance/proof.rs,maintenance/protocol.rs}`：命令白名单、面板与附件 IPC 参数全面从 `nodeId` / `workflow.sqlite` 升级为 `sessionId` / `project.sqlite`。
- `src/shared/{types.ts,commands.ts,panels.ts,project-items.ts,snapshots.ts,review-gate.ts,conversation-order.ts}`：重写为 `SessionView`、`sessionId`、`nativeThreadId` 与精简命令联合类型。
- `src/renderer/{App.tsx,ProjectManagement.tsx,SessionPane.tsx,HumanReviews.tsx,Conversation.tsx,ComfyWorkspace.tsx,desktop-api.ts,session-attachment-imports.ts,NodeAvatar.tsx,NodeDetailsButton.tsx,PixelNodeStatus.tsx}`：接入新 `SessionView` 与 B1 单屏布局。
- `native/desktop/frontend/{workbench-fixture.ts,verify-workbench.ts,verify-engine-workbench.ts,verify-panels.ts,acceptance/review.ts,acceptance/review-fixture.test.ts}` 与 `scripts/verify-engine-workbench.mjs`：升级桌面端到端验收夹具与生命周期验证。

### 删除的废弃文件
- 引擎层：`native/engine/src/{graph.rs,history.rs,templates.rs,demo.rs}`，以及废弃的边/模板集成测试 `native/engine/tests/{edge-session.mjs,generate-project.ts}`。
- 共享层：`src/shared/{edge-geometry.ts,group-geometry.ts,workflow-layout.ts,templates.ts,template-setup.ts}`（并从 `package.json` 移除不再使用的 `@xyflow/system`）。
- 渲染层：`src/renderer/{Workbench.tsx,EditableEdge.tsx,WorkflowGroups.tsx,TemplateSetup.tsx,NodeSettings.tsx,NodePanels.tsx}`。
- 旧画布测试：`tests/{canvas-activity.test.ts,canvas-autosave.test.ts,canvas-layout.test.ts,collaboration-renderer.test.ts,edge-geometry.test.ts,group-orthogonal.test.ts,grouped-cycle-fixture.ts,web-product.test.ts,web-template-fixture.ts,workflow-group-layout.test.ts,workflow-groups-renderer.test.ts,workflow-layout.test.ts,workflow-reset-renderer.test.ts}`。

---

### Pre-Step: Issue 与工作分支建档（按 `AGENTS.md` 强制流程）

- [ ] **Step 1: 创建 GitHub Issue 并切出工作分支**

在 `shenmuegit/mixcat` 创建 `enhancement` + `ready-for-agent` Issue（标题：`feat: replace node-edge workflow canvas with unified session and issue project workspace`，附 Agent Brief 与验收条件），记录编号 `<N>`，从核实过的 `main` 切出分支 `codex/issue-<N>-unified-project-workspace`，并将 `docs/design/2026-12-31-unified-project-workspace-design.md` 与本计划文件提交为基线文档提交。

---

### Task 1: 引擎新存储 Schema（`project.sqlite` v1）与旧 `.mixcat/` 安全自动清理

**Files:**
- Create: `native/engine/src/legacy_cleanup.rs`
- Modify: `native/engine/src/lib.rs`
- Modify: `native/engine/src/state.rs`
- Modify: `native/engine/src/store.rs`
- Modify: `native/engine/src/storage.rs`
- Delete: `native/engine/src/history.rs`
- Test: `native/engine/tests/project_store.rs`

**Interfaces:**
- Produces:
  - `pub const PROJECT_STATE_FILE: &str = ".mixcat/state/project.sqlite";`
  - `pub const PROJECT_SCHEMA_VERSION: i64 = 1;`
  - `legacy_cleanup::cleanup_legacy_if_needed(root: &Path) -> Result<Option<LegacyProjectSeed>, String>` where `pub struct LegacyProjectSeed { pub id: Option<String>, pub name: String, pub template: Option<String> }`
  - `state::initial_project_state(root: &Path, id: String, name: String, mode: &str, comfy: bool, now: &str) -> Value`（生成 `schema_version = 1` 的初始 JSON：包含 `project`、`sessions` [普通项目 1 个 `默认会话` `kind: "chat"`；ComfyUI 项目 1 个 `comfy-assistant` `kind: "comfy"`]、空 `tasks`/`activities`/`conversation`/`humanReviews`）
  - `state::decode_project(root: &Path, schema: i64, body: &str) -> Result<Value, String>`（仅接受 `schema == 1`，校验 `sessions` 数组及 `primaryIssueId` 唯一性，拒绝任何旧 `nodes`/`edges`/`reviewPolicy` 结构）

- [ ] **Step 1: 在 `native/engine/tests/project_store.rs` 编写失败测试（覆盖 `project.sqlite` v1 初始化与 Review Focus #2 旧目录清理保护）**

```rust
#[test]
fn legacy_workflow_sqlite_is_cleaned_without_touching_repo_files_or_comfy_and_canvases() {
    let dir = temp_project_dir("legacy-cleanup");
    fs::write(dir.join("README.md"), "# User Doc\nkeep me").unwrap();
    fs::create_dir_all(dir.join(".git")).unwrap();
    fs::write(dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::create_dir_all(dir.join(".mixcat/canvases")).unwrap();
    fs::write(dir.join(".mixcat/canvases/board.excalidraw"), "{}").unwrap();
    fs::create_dir_all(dir.join(".mixcat/comfy")).unwrap();
    fs::write(dir.join(".mixcat/comfy/state.sqlite"), b"comfy-bytes").unwrap();
    write_legacy_v4_workflow_sqlite(&dir, "proj-comfy-1", "旧生图项目", Some("comfyui"));

    let seed = mixcat_engine::legacy_cleanup::cleanup_legacy_if_needed(&dir)
        .unwrap()
        .expect("detected legacy state");
    assert_eq!(seed.id.as_deref(), Some("proj-comfy-1"));
    assert_eq!(seed.template.as_deref(), Some("comfyui"));
    assert!(!dir.join(".mixcat/state/workflow.sqlite").exists());
    assert!(!dir.join(".mixcat/items").exists());
    assert_eq!(fs::read_to_string(dir.join("README.md")).unwrap(), "# User Doc\nkeep me");
    assert_eq!(fs::read(dir.join(".mixcat/comfy/state.sqlite")).unwrap(), b"comfy-bytes");
    assert!(dir.join(".mixcat/canvases/board.excalidraw").exists());
}
```

- [ ] **Step 2: 运行存储测试确认失败**

Run: `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test project_store`
Expected: FAIL（`legacy_cleanup` 模块不存在，`store.rs` 仍指向 `workflow.sqlite` 且 schema 为 4）。

- [ ] **Step 3: 实现 `legacy_cleanup.rs` 并重构 `state.rs`、`store.rs`、`storage.rs`（移除 `history.rs`）**

- 在 `legacy_cleanup.rs` 中：若 `project.sqlite` 不存在且存在 `.mixcat/state/workflow.sqlite`（或旧 `.mixcat/items`），只读尝试从旧 `workflow.sqlite` 提取 `project.name`、以及当 `project.template == "comfyui"`（或 `.mixcat/comfy/state.sqlite` 存在）时保留 `project.id` 与 `template = Some("comfyui")`，随后仅删除 `.mixcat/state/workflow.sqlite*`、`.mixcat/state/writer.sqlite*`、`.mixcat/read-snapshots`、`.mixcat/attachments`、`.mixcat/items`。
- 在 `state.rs`、`store.rs`、`storage.rs` 中：切换文件名为 `project.sqlite`，`schema_version` 固定为 `1`，校验顶层数组 `["sessions", "tasks", "activities", "conversation", "humanReviews"]`，删除 `history.rs`。

- [ ] **Step 4: 运行 `mixcat-engine` 库与 `project_store` 测试确认通过**

Run: `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --lib --test project_store`
Expected: PASS

- [ ] **Step 5: 提交 Task 1**

```bash
git add native/engine/src/lib.rs native/engine/src/legacy_cleanup.rs native/engine/src/state.rs native/engine/src/store.rs native/engine/src/storage.rs native/engine/tests/project_store.rs
git rm native/engine/src/history.rs
git commit -m "feat(engine): switch project store to project.sqlite v1 with safe legacy cleanup"
```

---

### Task 2: 引擎单会话执行模型、1:1 Issue 会话原子绑定、单会话控制与精简 MCP 网关

**Files:**
- Create: `native/engine/src/session_model.rs`
- Modify: `native/engine/src/main.rs`
- Modify: `native/engine/src/project.rs`
- Modify: `native/engine/src/items.rs`
- Modify: `native/engine/src/items/mutations.rs`
- Modify: `native/engine/src/documents.rs`
- Modify: `native/engine/src/reviews.rs`
- Modify: `native/engine/src/mcp.rs`
- Modify: `native/engine/src/mcp_reads.rs`
- Modify: `native/engine/src/delivery.rs`
- Modify: `native/engine/src/attachments.rs`
- Modify: `native/engine/src/workflow.rs`
- Modify: `native/engine/src/workflow_state.rs`
- Modify: `native/engine/src/workflow_state/controls.rs`
- Modify: `native/engine/src/commands.rs`
- Modify: `native/engine/src/commands/removal.rs`
- Delete: `native/engine/src/{graph.rs,templates.rs,demo.rs}`
- Test: `native/engine/tests/{workflow.rs,controls.rs,mcp_workflow.rs,acp_workflow.rs,business.rs,project_snapshot.rs}`

**Interfaces:**
- Consumes: `legacy_cleanup::cleanup_legacy_if_needed`, `state::initial_project_state`, `ProjectStore` from Task 1.
- Produces:
  - `SESSION_TOOLS = ["get_project_context", "read_history", "request_review", "get_review", "search_project_items", "get_project_item", "update_project_item"]`（ComfyUI 会话追加 `COMFY_TOOLS`；彻底移除 `edge_*`、`handoff`、`send_message`、`get_delivery`、`complete_task`、`update_workflow`）。
  - IPC 引擎命令集合：
    - `create_project { name, root, template?: "comfyui" }`
    - `save_session { projectId, session }` / `delete_session { projectId, sessionId }`
    - `start { projectId, sessionId?, issueId?, instruction, mode, work_context? }`
    - `send_message { projectId, sessionId?, issueId?, input, mode, work_context? }`
    - `steer_session_message { projectId, sessionId, taskId, activeTaskId, expectedTurnId }`
    - `pause_session { projectId, sessionId }` / `resume_session { projectId, sessionId }` / `stop_session { projectId, sessionId }`
    - `reset_sessions { projectId, confirmed }`
    - `catalog { projectId, sessionId? }` / `read_history { projectId, sessionId }`
    - `decide_review` / `withdraw_review` / `cancel_review_task`
  - MCP `request_review` 输入：`{ request_id, kind?: "review" | "question", review_key?: string, title, content, attachments?, item_ids?, comment_ids? }`（无 `checkpoint_id`，同会话相同 `review_key` 新版本自动将上一待决核对标为 `superseded`）。
  - `ProjectItem` 约束：`kind` 仅限 `"issue" | "document"`；`ownerId` 仅限 `null | "user" | "agent"`；`WorkContext` 统一为 `{ primaryIssueId?: string | null, references: ItemReference[] }`。

- [ ] **Step 1: 编写失败引擎集成测试（覆盖 Review Focus #1 并发 `issueId` 唯一绑定、#3 `stop_session` 隔离性、#4 运行态删除拦截与无 `edge_*` MCP 目录）**

在 `native/engine/tests/workflow.rs`、`controls.rs` 与 `mcp_workflow.rs` 中编写断言：
```rust
#[test]
fn send_message_with_issue_id_lazily_creates_unique_issue_session() {
    // 对同一 issueId 连续提交两次 send_message，断言 state["sessions"] 中仅存在 1 个
    // kind == "issue" && primaryIssueId == issue_id 的会话，且 2 个 task 均绑定到该 sessionId。
}

#[test]
fn stop_session_cancels_only_target_session_without_interrupting_sibling_session() {
    // 同时启动 chat 会话 s1 与 issue 会话 s2；执行 {"type":"stop_session","projectId":pid,"sessionId":s1}；
    // 断言 s1 的运行中与排队 task 变为 cancelled，而 s2 保持 running 并可正常完成回合。
}

#[test]
fn mcp_tools_list_exposes_only_session_tools_without_edge_or_handoff() {
    // 调用 MCP tools/list，断言工具名集合精确等于 SESSION_TOOLS，不含任何 "edge_"、"handoff"、"send_message"、"update_workflow"。
}
```

- [ ] **Step 2: 运行引擎测试确认失败**

Run: `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test workflow --test controls --test mcp_workflow`
Expected: FAIL

- [ ] **Step 3: 实现 `session_model.rs` 并更新引擎全部执行、控制、核对、项目项与 MCP 模块**

- 在 `project.rs` 的 `load_projects` 与 `commands.rs` 的打开/创建路径接入 `legacy_cleanup::cleanup_legacy_if_needed`：遇到旧项目目录自动清理旧 `.mixcat` 状态、用原名称初始化 `project.sqlite` 并调用 `documents::discover` 重新扫描已有 Markdown 文档。
- 在 `session_model.rs` 中实现 `ensure_issue_session(state, issue_id, now)`（校验该 Issue 存在且未归档；若已有 `primaryIssueId == issue_id` 的会话则直接返回其 `sessionId`，否则原子创建 `kind: "issue"` 会话）及 `delete_session`（拒绝 `starting | running | pausing | resuming` 或有 `queued | running | paused | waiting_review | needs_reconciliation` 任务的会话；删除空闲会话时一并清理其挂起记录，不删除关联 Issue）。
- 在 `items/mutations.rs` 中：移除 `todo` / `legacyTodoType` / `primary_todo_id`；将 `ownerId` 校验改为 `null | "user" | "agent"`；若归档 Issue 时其绑定的会话处于活动/未完成状态，返回明确错误 `"该 Issue 关联的执行会话正在运行或等待处理，请先停止会话后再归档。"`。
- 在 `controls.rs` 与 `workflow.rs` 中实现单会话 `stop_session`（向当前会话在途 turn 发送 `interrupt_turn`，仅取消 `task["sessionId"] == session_id` 的未完成任务与挂起请求/核对）与 `reset_sessions`。
- 在 `reviews.rs` 与 `mcp.rs` 中移除 `reviewPolicy` / `checkpointId` / `edges`，切换为 `kind: "review" | "question"` + 可选 `review_key`。
- 删除 `graph.rs`、`templates.rs`、`demo.rs` 并更新 `native/engine/tests/*.rs`（含 `acp_workflow.rs`、`business.rs`、`project_snapshot.rs`）。

- [ ] **Step 4: 运行整个 `mixcat-engine` 测试套件确认 100% 通过**

Run: `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine`
Expected: PASS（0 warnings，全部单元与集成测试通过）。

- [ ] **Step 5: 提交 Task 2**

```bash
git add native/engine
git commit -m "feat(engine): replace workflow graph with single-session execution and issue sessions"
```

---

### Task 3: Rust 桌面壳层（`mixcat-desktop`）命令白名单与 `sessionId` 面板/附件适配

**Files:**
- Modify: `native/desktop/command-fields.json`
- Modify: `native/desktop/src/workbench_protocol.rs`
- Modify: `native/desktop/src/engine_connection.rs`
- Modify: `native/desktop/src/panels.rs`
- Modify: `native/desktop/src/panels/{model.rs,files.rs,native.rs,media_server.rs}`
- Modify: `native/desktop/src/maintenance/{model.rs,proof.rs,protocol.rs}`

**Interfaces:**
- Consumes: Task 2 引擎 IPC 命令名称与字段结构、`.mixcat/state/project.sqlite` 路径。
- Produces:
  - `command-fields.json` 精确白名单：移除全部旧节点/边/分组/模板/全局停止命令；注册 `save_session`、`delete_session`、`pause_session`、`resume_session`、`stop_session`、`steer_session_message`、`reset_sessions`，并将 `start` / `send_message` 升级为 `["input"/"instruction", "issueId", "mode", "projectId", "sessionId", "type", "work_context"]`，`catalog` / `read_history` 升级为 `sessionId`。
  - Tauri 命令 `choose_attachments(project_id, session_id)`、`preview_attachment(project_id, session_id, artifact_id, thumbnail)`、`choose_panel_file(project_id, session_id, generation)` 与 `panel_command`（`PanelScope` 使用 `sessionId`）。

- [ ] **Step 1: 在 `workbench_protocol.rs` 与 `panels/model.rs` 更新/新增失败单测**

```rust
#[test]
fn workbench_protocol_accepts_session_commands_and_rejects_retired_workflow_commands() {
    assert!(application(&json!({"id":"cmd-1","command":{"type":"stop_session","projectId":"p1","sessionId":"s1"}})).is_ok());
    assert!(application(&json!({"id":"cmd-2","command":{"type":"send_message","projectId":"p1","issueId":"i1","mode":"codex","input":[]}})).is_ok());
    for retired in ["save_edge", "save_node", "save_group", "template_setup", "reset_workflow", "pause_node"] {
        assert!(application(&json!({"id":"cmd-x","command":{"type":retired,"projectId":"p1"}})).is_err());
    }
}
```

- [ ] **Step 2: 运行 `mixcat-desktop` 测试确认失败**

Run: `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-desktop -- --test-threads=2`
Expected: FAIL

- [ ] **Step 3: 更新 `command-fields.json`、`workbench_protocol.rs`、`panels*`、`engine_connection.rs` 与 `maintenance*`**

- 在 `workbench_protocol.rs` 中校验 `["sessionId", "issueId", "mode", "instruction", "agent"]` 为字符串类型。
- 在 `panels.rs` 与 `panels/{model.rs,files.rs,native.rs,media_server.rs}` 中把 `nodeId` / `node_id` / `project.sqlite` 查找全面替换为 `sessionId` / `session_id` / `.mixcat/state/project.sqlite`。
- 在 `maintenance/{model.rs,proof.rs,protocol.rs}` 中将 Comfy 助手命令与证据校验对齐到 `sessionId: "comfy-assistant"` 与 `.mixcat/state/project.sqlite`。

- [ ] **Step 4: 运行 `mixcat-desktop` 完整测试套件确认通过**

Run: `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-desktop -- --test-threads=2`
Expected: PASS

- [ ] **Step 5: 提交 Task 3**

```bash
git add native/desktop
git commit -m "feat(desktop): migrate IPC command whitelist and panel bindings to sessionId"
```

---

### Task 4: TypeScript 共享领域契约重构与废弃工作流模块清理

**Files:**
- Modify: `package.json`
- Modify: `src/shared/types.ts`
- Modify: `src/shared/commands.ts`
- Modify: `src/shared/panels.ts`
- Modify: `src/shared/project-items.ts`
- Modify: `src/shared/snapshots.ts`
- Modify: `src/shared/review-gate.ts`
- Modify: `src/shared/conversation-order.ts`
- Modify: `src/renderer/desktop-api.ts`
- Modify: `src/renderer/session-attachment-imports.ts`
- Delete: `src/shared/{edge-geometry.ts,group-geometry.ts,workflow-layout.ts,templates.ts,template-setup.ts}`
- Delete: `tests/{canvas-activity.test.ts,canvas-autosave.test.ts,canvas-layout.test.ts,collaboration-renderer.test.ts,edge-geometry.test.ts,group-orthogonal.test.ts,grouped-cycle-fixture.ts,web-product.test.ts,web-template-fixture.ts,workflow-group-layout.test.ts,workflow-groups-renderer.test.ts,workflow-layout.test.ts,workflow-reset-renderer.test.ts}`
- Test: `tests/{desktop-commands.test.ts,snapshots.test.ts,native-contracts.test.ts,rust-workbench-bridge.test.ts}`

**Interfaces:**
- Consumes: Task 2 & Task 3 JSON IPC 契约。
- Produces:
  - `src/shared/types.ts`: `SESSION_TOOLS`, `SessionTool`, `SessionKind` (`'chat' | 'issue' | 'comfy'`), `SessionStatus`, `SessionDefinition`, `SessionView` (`nativeThreadId`), `TaskView` (`sessionId`, `nativeThreadId`), `ConversationEntry` (`sessionId`), `HumanReviewView` (`kind?: 'review' | 'question'`, `reviewKey?: string`, `sessionId`), `ProjectSnapshot` (`sessions`), `AppCommand`, `DesktopApi` (`chooseAttachments(projectId, sessionId)` 等)。
  - `src/shared/project-items.ts`: `ItemKind = 'issue' | 'document'`, `IssueOwnerId = 'user' | 'agent' | null`, `WorkContext = { primaryIssueId?: string | null; references: ItemReference[] }`。
  - `src/shared/panels.ts`: `SessionPanel` / `PanelSnapshot` / `PanelCommand` 统一使用 `sessionId`。

- [ ] **Step 1: 更新 `tests/desktop-commands.test.ts` 与 `tests/snapshots.test.ts` 断言新 `sessions` 快照与命令契约**

断言 `SnapshotReceiver` 增量合并 `selected.sessions`、`AppCommand` 与 `native/desktop/command-fields.json` 字段逐项完全一致、且 `parseWorkContext` 仅接受 `primaryIssueId` 与 `'issue' | 'document'` 引用。

- [ ] **Step 2: 运行契约测试确认失败**

Run: `node --import tsx --test tests/desktop-commands.test.ts tests/snapshots.test.ts tests/native-contracts.test.ts tests/rust-workbench-bridge.test.ts`
Expected: FAIL

- [ ] **Step 3: 重写 `src/shared/*`、`desktop-api.ts`、`session-attachment-imports.ts` 并删除废弃画布/模板共享文件及旧测试**

从 `package.json` 移除不再被引用的 `@xyflow/system`（保留 `@xyflow/react` 供 `Notes.tsx` 使用），删除上述废弃共享模块与画布测试文件。

- [ ] **Step 4: 运行共享层与桥接测试确认通过**

Run: `node --import tsx --test tests/desktop-commands.test.ts tests/snapshots.test.ts tests/native-contracts.test.ts tests/rust-workbench-bridge.test.ts tests/native-conversation.test.ts`
Expected: PASS

- [ ] **Step 5: 提交 Task 4**

```bash
git add package.json src/shared src/renderer/desktop-api.ts src/renderer/session-attachment-imports.ts tests
git commit -m "refactor(shared): replace workflow node/edge contracts with unified session types"
```

---

### Task 5: 单会话 `SessionPane`（含 `stop_session`）、双模式 `HumanReviews` 与画布组件下线

**Files:**
- Create: `src/renderer/SessionSettings.tsx`
- Create: `src/renderer/SessionPanels.tsx`
- Modify: `src/renderer/SessionPane.tsx`
- Modify: `src/renderer/HumanReviews.tsx`
- Modify: `src/renderer/Conversation.tsx`
- Modify: `src/renderer/ComfyWorkspace.tsx`
- Modify: `src/renderer/{NodeAvatar.tsx,NodeDetailsButton.tsx,PixelNodeStatus.tsx}`
- Delete: `src/renderer/{Workbench.tsx,EditableEdge.tsx,WorkflowGroups.tsx,TemplateSetup.tsx,NodeSettings.tsx,NodePanels.tsx}`
- Test: `tests/{session-renderer.test.ts,human-review-renderer.test.ts,comfy-renderer.test.ts}`

**Interfaces:**
- Consumes: `SessionView`, `SessionPanel`, `HumanReviewView`, `AppCommand` from Task 4.
- Produces:
  - `SessionPane({ snapshot, runtime, execute, sessionId, issueForDraft?, ... })`:
    - 支持两种挂载模式：① 已存在会话（`sessionId` 对应 `snapshot.sessions` 中的会话）；② 未启动的 Issue 草稿态（传入 `issueForDraft: Pick<ProjectItem, 'id' | 'number' | 'title' | 'acceptance'>`，`sessionId` 为 `null`，允许预先配置模型/技能并在发送首条消息时派发 `{ type: 'send_message', projectId, issueId: issueForDraft.id, input, mode, work_context }`）。
    - 会话头部提供单会话操作：**`暂停`（`pause_session`）**、**`启用`（`resume_session`）**、以及运行/排队态可见的 **`停止`（`stop_session`）** 按钮，外加针对空闲会话的重命名与删除入口（覆盖 Review Focus #4）。
  - `HumanReviews`：按 `review.kind === 'question'` 区分「待回答」与「待核对」，无 `checkpointId` / `reviewPolicy` 依赖。

- [ ] **Step 1: 在 `tests/session-renderer.test.ts` 与 `tests/human-review-renderer.test.ts` 编写失败测试**

测试断言：
1. 运行中会话渲染「停止」按钮，点击触发 `{ type: 'stop_session', projectId, sessionId }`；运行中会话的「删除会话」按钮处于禁用态。
2. 未启动 Issue 空态下输入消息点击发送，触发 `{ type: 'send_message', projectId, issueId, ... }`。
3. 无 `checkpointId` 的 `HumanReviewView` 按 `kind: 'review'` 正常渲染 `通过` / `提出修改` / `撤回`，按 `kind: 'question'` 正常渲染选项与回答提交。

- [ ] **Step 2: 运行会话与核对渲染测试确认失败**

Run: `node --import tsx --test tests/session-renderer.test.ts tests/human-review-renderer.test.ts tests/comfy-renderer.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `SessionSettings.tsx`、`SessionPanels.tsx`、升级 `SessionPane.tsx`、`HumanReviews.tsx`、`Conversation.tsx`、`ComfyWorkspace.tsx`，并删除 `Workbench.tsx` 等画布组件**

保持每个组件文件职责单一且低于 800 行（若 `SessionPane.tsx` 原已超过 800 行，将头部控制栏或草稿启动区拆为子模块以收敛体积）。

- [ ] **Step 4: 运行会话、人工核对与 Comfy 渲染测试确认通过**

Run: `node --import tsx --test tests/session-renderer.test.ts tests/human-review-renderer.test.ts tests/comfy-renderer.test.ts`
Expected: PASS

- [ ] **Step 5: 提交 Task 5**

```bash
git add src/renderer tests/session-renderer.test.ts tests/human-review-renderer.test.ts tests/comfy-renderer.test.ts
git commit -m "feat(renderer): upgrade SessionPane for single-session stop, lazy issue start, and remove canvas"
```

---

### Task 6: 方案 B1 两态左侧主抽屉、`IssueSessionWorkspace` 与无模板项目创建

**Files:**
- Create: `src/renderer/ProjectSidebarNav.tsx`
- Create: `src/renderer/IssueSessionWorkspace.tsx`
- Create: `tests/project-workspace-renderer.test.ts`
- Modify: `src/renderer/App.tsx`
- Modify: `src/renderer/ProjectManagement.tsx`
- Modify: `src/renderer/{ProjectManagement.css,WorkspaceNavigation.css,ProjectSetup.css,styles.css}`
- Modify: `tests/{project-items-renderer.test.ts,agent-runtime-renderer.test.ts,settings-delete-renderer.test.ts,renderer.test.ts}`

**Interfaces:**
- Consumes: `SessionPane` from Task 5; `SessionView`, `ProjectItem`, `AppCommand` from Task 4.
- Produces:
  - `ProjectSidebarNav`: 当 `section === 'projects' && openProject && snapshot?.selected` 时直接渲染在 `aside.workspace-sidebar` 内（无三层侧边栏！），包含：
    1. 返回全部项目 + 项目快速切换器 + 项目更多操作（`重命名项目`、`重置全部会话` [`reset_sessions`]、`删除项目` [`delete_project` 二次确认]）；
    2. 若 `project.template === 'comfyui'`，置顶 `🎨 ComfyUI 画布`；
    3. `📋 Issue 总表`（未完成计数）与 `📄 文档库`（文档计数 + 警告标识）；
    4. `💬 临时会话`（`＋` 新建临时会话，展示各 `kind === 'chat'` 会话状态圆点与 `⚑` 待核对/待回答标记）；
    5. `📋 Issue 任务树`（`＋` 新建根级 Issue，紧凑父子折叠树，默认显示 `open | doing | blocked` 并提供「显示已结束」开关，行尾联动显示对应 `kind === 'issue'` 会话的运行状态与 `⚑` 标记）。
  - `IssueSessionWorkspace`: 顶部固定上下文栏（`@I-编号 标题`、`状态` 下拉、`优先级` 下拉、切换 `done | canceled` 或重开时的**轻量内联「处理说明」确认浮层**、单行验收条件预览、「＋ 子 Issue」、「详情与讨论」分栏开关）+ 按需展开的 Issue 详情与评论编辑栏 + 下方 `SessionPane`（已绑定会话或未启动草稿态）。
  - `CreateProject`（`App.tsx`）：仅「项目名称」与「项目目录」，无模板选择，无 `TemplateSetup`。
  - `ProjectManagement.tsx`（`Issue 总表` 与 `文档库`）：负责人下拉与筛选固定为 `未分配 | 我 | Agent`；Issue 详情底部改为 **「进入执行会话」** 按钮，点击直接切到该 Issue 的 `IssueSessionWorkspace`；点击会话消息反向引用直接跳转到对应临时会话或 Issue 会话消息。

- [ ] **Step 1: 在 `tests/project-workspace-renderer.test.ts` 编写失败测试（含 Review Focus #5 顶栏结束态内联处理说明与草稿保留）**

测试覆盖：
1. 新建项目弹窗不存在任何工作流模板选项；创建后 `workspace-sidebar` 切换为项目导航（不产生双侧边栏），默认选中 `默认会话`。
2. 左侧点击 `＋ 新建临时会话` 创建 `临时会话 1` 并可切换聊天；左侧树点击未启动的 `I-1` 右侧展示顶部上下文栏与空态输入框。
3. **Review Focus #5**：在 `I-1` 底部输入框填写未发送草稿 `"帮我先查日志"`，随后在顶部状态下拉切到 `已完成`：弹出内联「处理说明」输入框；若 `I-1` 存在未完成子项 `I-2` 或说明为空，展示错误提示且底部输入框草稿 `"帮我先查日志"` 原样保留；填好说明且子项完成后提交成功。
4. 点击 `📋 Issue 总表` 展开完整树表，点击详情中的「进入执行会话」切回该 Issue 的执行工作视图。

- [ ] **Step 2: 运行工作区渲染测试确认失败**

Run: `node --import tsx --test tests/project-workspace-renderer.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `ProjectSidebarNav.tsx`、`IssueSessionWorkspace.tsx`，改造 `App.tsx` 与 `ProjectManagement.tsx` 并更新既有渲染测试**

确保所有焦点管理、窄屏抽屉收起（`compactSidebarOpen`）、未保存草稿离开提示（`confirmProjectNavigation`）与主题样式完整闭合。

- [ ] **Step 4: 运行 `tsc --noEmit` 与前端单元测试确认通过**

Run: `node --import tsx --test tests/project-workspace-renderer.test.ts tests/project-items-renderer.test.ts tests/agent-runtime-renderer.test.ts tests/settings-delete-renderer.test.ts tests/renderer.test.ts`
Expected: PASS

- [ ] **Step 5: 提交 Task 6**

```bash
git add src/renderer tests
git commit -m "feat(renderer): build B1 unified project sidebar, issue session workspace, and template-less create"
```

---

### Task 7: 桌面 CEF 验收套件适配、全量类型/测试门禁与正式客户端重启验收

**Files:**
- Modify: `native/desktop/frontend/workbench-fixture.ts`
- Modify: `native/desktop/frontend/verify-workbench.ts`
- Modify: `native/desktop/frontend/verify-engine-workbench.ts`
- Modify: `native/desktop/frontend/verify-panels.ts`
- Modify: `native/desktop/frontend/acceptance/review.ts`
- Modify: `native/desktop/frontend/acceptance/review-fixture.test.ts`
- Modify: `scripts/verify-engine-workbench.mjs`
- Modify: `docs/design/README.md`（登记本设计文档与实施计划索引，标注已覆盖的历史工作流文档）

**Interfaces:**
- Consumes: Tasks 1–6 全栈新协议与 B1 界面。
- Produces:
  - 真实 Chromium/CEF 桌面端 `frontend`（`open` + `reopen` 人工核对/提问全流程）与 `lifecycle`（独立引擎建项目、发消息、退出恢复、面板与旧目录兼容）端到端绿灯证据。
  - 最终合并至 `main` 后重建并启动的真实 Mixcat 桌面客户端。

- [ ] **Step 1: 更新 `native/desktop/frontend/*` 与 `scripts/verify-engine-workbench.mjs` 并修正任何剩余 `tsc --noEmit` 引用**

将 `workbench-fixture.ts`、`verify-workbench.ts`（将原“画布存在性检查”升级为“B1 项目侧边栏 + 会话输入框 + 文档/Issue 视图验证”）、`verify-panels.ts`、`acceptance/review.ts`、`verify-engine-workbench.ts` 与 `scripts/verify-engine-workbench.mjs` 中的 `nodes` / `nodeId` / `workflow.sqlite` 全部对齐到 `sessions` / `sessionId` / `project.sqlite`。同时在 `docs/design/README.md` 顶部补充 `2026-12-31` 设计与实施计划索引。

- [ ] **Step 2: 运行全仓 TypeScript 类型检查与全部 Node 测试**

Run:
- `node node_modules/typescript/bin/tsc --noEmit`
- `node --import tsx --test tests/*.test.ts native/desktop/frontend/acceptance/review-fixture.test.ts`
Expected: PASS（0 类型错误，全部测试通过）。

- [ ] **Step 3: 运行全仓 Rust 测试套件（`mixcat-connection` + `mixcat-engine` + `mixcat-desktop`）**

Run:
- `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-connection`
- `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine`
- `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-desktop -- --test-threads=2`
Expected: PASS

- [ ] **Step 4: 构建发布版二进制并执行真实 CEF 渲染与独立引擎生命周期验收**

Run:
- `node scripts/build.mjs`
- `node scripts/verify-rust-desktop.mjs frontend`
- `node scripts/verify-rust-desktop.mjs lifecycle`
Expected: 构建成功，`frontend` 与 `lifecycle` 均输出 `"ok": true`。

- [ ] **Step 5: 提交、双代理代码审查、创建 PR、等待 CI 全绿合并、同步 `main` 并重建重启真实客户端（按 `AGENTS.md`）**

1. 提交 Task 7 改动，并行运行两轴 `code-reviewer` 子代理（仓库规范轴 + 设计规格/Issue 验收轴），修复所有发现的问题并复测。
2. 推送分支并创建关联 `Closes #<N>` 的 PR，等待 GitHub Actions Windows + macOS 全部 CI 检查通过后合并至 `main`，删除本地与远端临时分支。
3. 切回并同步最新 `main`，安全停止旧客户端（确认无活动任务），运行 `node scripts/build.mjs`、`node scripts/verify-rust-desktop.mjs frontend` 与 `node scripts/start.mjs`，核实运行中 `mixcat-desktop.exe` 与 `mixcat-engine.exe` 的路径、构建时间、启动时间及最新 `desktop ready` 日志后向用户交付。
