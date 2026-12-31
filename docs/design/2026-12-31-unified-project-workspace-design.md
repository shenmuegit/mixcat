# 取消节点连线工作流：单屏会话与 Issue 驱动项目工作区设计规格

日期：2026-12-31  
状态：待用户审批（设计草案）

---

## 1. 背景、意图与为什么现在改造（Intent & Why）

Mixcat 现有的普通项目采用“多节点 + 动态条件边”的工作流画布模式（基于 `@xyflow/react` 的节点图、4 种预置多节点模板、`edge_*` 动态条件边 MCP 投递工具、`WorkflowGroup` 分组框以及跨节点 `reviewPolicy` 检查点依赖链）。在实际使用中暴露出三个根本痛点：

1. **双重编排与高复杂度**：底层接入的全局 Agent 运行时（`Codex` 与 `Antigravity`）本身已具备自主规划、读写文件、调用技能（如 Superpowers / ECC）和内部派生子代理的能力；外层再套用 3～8 个角色节点与十几条双向条件边，导致连线密集如蜘蛛网、上下文在多个节点会话间碎片化传递。
2. **用户交互心智负担重**：打开项目首先面对一张抽象拓扑图，无论是想随手问一个临时问题，还是推进一项已规划的任务，用户都不得不先判断“该点哪个角色节点”、并在多个节点面板间来回切换查看谁在等待或阻塞。
3. **遮蔽了真正的核心项目资产**：项目内已具备成熟的 **统一 Issue 树**、**项目 Markdown 文档库** 与 **人工核对 / 原生提问机制**，但连线画布挡在了用户与这些资产之间。

**本次改造的核心意图**：彻底取消普通项目的节点连线工作流模式，收敛为**一屏收拢侧边栏的项目工作区（方案 B1）**——让**临时任务**可以直接在清爽的聊天工作区随手开聊，**已规划任务**直接以 Issue 为主视角推进（每个 Issue 绑定专属执行会话），并按**工程路径 2**彻底重构前后端模型与存储 Schema，直接清理旧工作流历史数据，不留新旧混杂的兼容包袱。

---

## 2. 目标、非目标与反目标

### 2.1 目标（Goals）
- **取消工作流画布与模板**：移除普通项目的 React Flow 节点连线图、条件边、分组框、节点二维坐标、新建项目时的 4 种工作流模板选择以及 `TemplateSetup` 模板插件安装引导。
- **一屏收拢侧边栏工作区（方案 B1）**：
  - 打开项目后直接复用全局左侧抽屉（`workspace-sidebar`），自上而下承载：**当前项目切换/返回与操作菜单**、**`Issue 总表` 与 `文档库` 两个全局总览入口**、**`临时会话` 列表（含快速新建）**、**`Issue 任务树`（含快速新建）**。
  - 点击左侧任意「临时会话」或「具体 Issue」，右侧主区一屏直达对应的对话工作区；点击「Issue 总表」或「文档库」，右侧主区展开完整的多列树形规划表格或三栏 Markdown 文档工作区。
- **1 个 Issue 对应 1 个专属执行会话**：点击左侧或总表中的某个 Issue 即可查看并推进其专属执行会话；未启动过的 Issue 在用户发送第一条消息时惰性创建并唯一绑定该 Issue 的会话，自动注入该 Issue 的标题、正文与验收条件。
- **彻底重构领域模型与直接清理历史工作流数据（路径 2）**：
  - 将前后端项目执行单元从 `nodes` / `nodeId` 全面重命名为 **`sessions` / `sessionId`**（底层原生协议线程 ID 明确命名为 `nativeThreadId`），彻底移除 `edges`、`groups`、`handoffs`、`messages`、`reviewPolicy`、`archivedNodes` 以及旧 `todo` 兼容别名。
  - 采用全新项目数据库 `.mixcat/state/project.sqlite`（`schema_version = 1`）。发现旧版 `.mixcat/state/workflow.sqlite` 或旧版 `.mixcat/` 运行时目录时直接清理旧状态文件并按新结构重新初始化（仅扫描保留磁盘上已有的真实项目源码与 Markdown 文档文件）。

### 2.2 非目标（Non-Goals）
- 不改动客户端其他顶层模块：**个人信息流（Feed）**、**个人待办（PersonalTodos）**、**独立笔记（Notes）**、**独立 Excalidraw 画布（Canvases）**、以及 **全局单一激活 Agent 运行时切换（Issue #537）** 保持现有行为。
- 本期不为每个会话自动拆分独立的 Git Worktree 目录；同一项目下的会话共享项目根目录 `root` 作为工作目录。
- `ComfyUI` 独立生图工作区（`ComfyWorkspace` 及其原生 ComfyUI 画布、`comfy_*` 工具、`--comfy-maintenance` / `--verify-comfy-native-live` / `--check-comfy-provider` 验证入口）不属于多节点角色工作流，保留其既有独立组件与维护验证能力，仅将会话标识字段对齐到新 `sessionId` 契约：
  - 普通新建项目 UI 不展示任何模板选择器，但底层 `create_project` IPC 命令继续接受可选 `template?: 'comfyui'` 以支持既有 ComfyUI 创建与维护脚本 **[工程决策]**。
  - 当打开 `template === 'comfyui'` 的项目时，左侧项目抽屉在 `📋 Issue 总表` 上方额外置顶 **`🎨 ComfyUI 画布`** 入口（默认打开该视图渲染 `ComfyWorkspace` 及其固定 `comfy-assistant` 会话，同时仍可切换使用该项目的临时会话、Issue 与文档库）**[工程决策]**。

### 2.3 反目标（Anti-Goals，出现即视为设计失败）
- **三层侧边栏并排挤压**：严禁在保留最左图标栏（`icon-rail`）和项目列表抽屉的同时，又在主工作区内再嵌一层会话/Issue 侧边栏。
- **残留跨会话传话诱导**：Agent 可见的 MCP 工具目录中不得残留任何 `edge_*`、`handoff`、`send_message`、`update_workflow` 工具。
- **伪重命名或双轨兼容泥潭**：不得在代码库中同时保留 `nodeId` 与 `sessionId` 双套字段别名或保留 `schema 1..=4` 历史迁移器。
- **误伤用户项目业务文件**：清理 `.mixcat/` 下的旧工作流历史状态时，严禁删除或改动 `.mixcat/` 以外的任何源码文件、Git 记录或用户 Markdown 文档原文件。

---

## 3. 约束条件（Constraints）

- **全局单一激活 Agent 约束**：继续严格遵守全局同一时刻仅有一个激活 Agent（`codex` 或 `antigravity`）的规则；项目内存在未完成任务或待处理人工核对时阻止全局运行时切换。
- **路径与安全边界**：遵循仓库路径校验规则（项目数据不写入 `C:\`，拒绝经过符号链接/重解析点的项目与运行时路径）；桌面壳层（`native/desktop/command-fields.json` 与 `workbench_protocol.rs`）对所有 IPC 命令字段执行严格白名单校验。
- **进程与端到端验证契约**：修改后须同步更新桌面端真实 CEF 渲染与生命周期验收脚本（`scripts/verify-rust-desktop.mjs`、`scripts/verify-engine-workbench.mjs`），确保双平台（Windows / macOS）CI 全绿并重启正式客户端核验。

---

## 4. 评估过的工程路径与选型（Approaches）

在方案评估阶段对比了以下路径：

1. **路径 1：前端重构为单屏会话工作区 + 引擎剪除图编排 + 底层存储保留 `nodes` 物理字段兼容老项目**
   - *优点*：无需改动底层 SQLite 表字段和桌面端 `nodeId` 面板绑定参数，老项目历史会话无需清理。
   - *缺点*：代码库内部长期残留 `nodes` / `nodeId` 物理命名与历史迁移分支，模型彻底度不足。
2. **路径 2（用户选定）：前后端连同 SQLite Schema、IPC 协议与领域命名彻底重构为 `sessions` / `sessionId`，历史工作流数据直接清理**
   - *优点*：彻底消除 `node` / `edge` / `group` / `handoff` / `todo` 全部历史债务，无需编写脆弱的离线历史迁移器，代码库大幅瘦身且概念完全自洽。
   - *缺点*：需要一次性同步更新 Rust 引擎、桌面壳层命令白名单/面板绑定、前端组件及测试套件；存量项目的旧工作流聊天记录将被直接清理重置。
3. **仅前端隐藏画布（已排除）**：后端仍创建多节点模板和条件边工具，无法消除双重编排与复杂度，直接排除。

**决策结果**：用户明确选择 **路径 2**，并确认**历史数据不需要保留，直接清理即可**。

---

## 5. 详细产品与技术设计

### 5.1 用户确认的交互与布局（方案 B1）

#### A. 新建项目
- 新建项目弹窗仅保留两个输入项：**项目名称**（必填，≤100 字符）与 **项目目录**（必填，本地绝对路径）。
- 移除工作流模板单选列表、移除 `create_project` 的普通模板分支及创建后的 `TemplateSetup` 能力安装弹窗与顶部提示条。
- 创建成功后：在 `.mixcat/state/project.sqlite` 初始化项目状态，自动扫描纳入项目目录内已有的 Markdown 文档，并自动创建 1 个默认临时会话（名称：`默认会话`，`kind: "chat"`）；进入项目后默认选中该会话，右侧直接可输入对话。

#### B. 左侧工作区抽屉（`workspace-sidebar` 两态复用）
- **未打开具体项目时（项目总览态）**：左侧抽屉展示全部项目列表；右侧主区展示项目卡片网格与「新建项目」入口。
- **打开某个具体项目后（项目工作态）**：左侧抽屉直接切换为当前项目的统一导航栏（可通过原有抽屉折叠按钮收起/展开，窄窗口下保持抽屉浮层行为）：
  1. **项目头部区**：
     - 「返回全部项目」入口 + 当前项目名称（点击可下拉快速切换到其他已注册项目）+ 项目「更多操作」菜单（`重命名项目`、`重置全部会话`、`删除项目`；其中 `删除项目` 保持现有 `delete_project` + `confirmedRoot` 永久删除整个项目目录的二次确认契约不变 **[工程决策]**）。
  2. **全局总览区（2 个固定导航项）**：
     - `📋 Issue 总表`（右侧显示活跃未完成 Issue 计数）
     - `📄 文档库`（右侧显示文档计数；存在缺失文件警告时显示提示点）
  3. **💬 临时会话区**：
     - 分组标题右侧带 `＋` 按钮（一键新建临时会话并自动聚焦右侧输入框；默认命名为 `临时会话 1`、`临时会话 2`…）。
     - 列表按最近活跃时间或创建顺序展示所有 `kind === 'chat'` 的会话；每项展示会话名称、实时状态图标（运行中、排队中、已暂停等）、待处理标记（存在待回答原生提问或待人工核对时显示醒目 `⚑` 徽标），右键或更多按钮支持**重命名会话**与**删除空闲会话**。
  4. **📋 Issue 任务树区**：
     - 分组标题右侧带 `＋` 按钮（快捷新建根级 Issue；保存后可直接定位到该 Issue）。
     - 以紧凑树形结构展示未归档 Issue（支持父子折叠/展开；默认展示未结束状态 `open` / `doing` / `blocked`，提供轻量开关切换是否显示 `done` / `canceled` 项 **[工程决策]**）。
     - 每个 Issue 节点展示：`I-编号` + 标题 + Issue 状态标识；若该 Issue 关联的执行会话正在运行、暂停或有待人工核对/提问，直接在行尾显示对应的运行状态图标与 `⚑` 徽标。

#### C. 右侧主工作区（4 种视图状态）
1. **临时会话视图**（选中左侧某个临时会话时）：
   - 全宽渲染升级后的 `SessionPane`（包含「会话 / 配置 / 工作面板」三个子页签）。
   - 保留完整的消息流渲染、`@` 引用项目 Issue 与文档、图片/文件附件预览与上传、运行中追问（steer）、**单会话级 `暂停` / `启用` / `停止当前回合`（`stop_session`，仅终止并取消当前会话在途与排队任务，不影响项目内其他并发会话）**[工程决策]、会话级模型/推理强度/技能/插件配置、右侧内嵌浏览器/文件工作面板（`SessionPanels`）、原生提问交互卡与人工核对卡。
2. **Issue 执行工作视图**（选中左侧树中的某个具体 Issue 时）：
   - **顶部固定 Issue 上下文栏**：展示 `@I-编号 标题`、可即时修改的 `状态` 下拉框与 `优先级` 下拉框、单行精简验收条件预览，以及 **「详情与讨论」侧滑/分栏开关** 和 **「＋ 子 Issue」** 快捷按钮。
     - 状态流转规则保持既有审计不变量：`open` / `doing` / `blocked` 之间切换点击即保存；切换为 `done` / `canceled` 或从结束态重新打开时，顶部栏弹出轻量内联「处理说明」确认浮层（校验无未结束子项并填写说明后提交），无需展开完整详情抽屉 **[工程决策]**。
   - **详情与讨论分栏（按需展开）**：点击「详情与讨论」可在右侧滑出或并排展开完整 Issue 编辑表单（标题、状态、优先级、负责人、类型、父 Issue、正文 `@` 引用编辑器、验收说明、状态变更处理说明、评论区、正反向引用与修改历史），无需跳回总表即可改完保存。其中 **负责人（`ownerId`）** 在取消角色节点后收敛为固定三态：`null`（未分配）、`'user'`（我）、`'agent'`（Agent），总表负责人筛选同步采用这三项 **[工程决策]**。
   - **下方主对话区（1 Issue : 1 专属会话）**：
     - 若该 Issue 已绑定专属会话（`kind === 'issue'`, `primaryIssueId === issue.id`）：直接渲染该会话的 `SessionPane`。
     - 若该 Issue 尚未启动过执行会话：展示带输入框的就绪空态（提示将围绕 `@I-编号` 的正文与验收条件执行，并允许在启动前调整模型/技能配置 **[工程决策]**）；用户发送第一条消息时，后端原子创建绑定该 `issueId` 的专属会话并启动首轮执行。
3. **Issue 总表视图**（选中左侧 `📋 Issue 总表` 时）：
   - 全宽渲染现有成熟的多列树形表格（关键词搜索、状态/负责人筛选、列排序、拖拽排序与拖入成为子项、`Alt+↑/↓` 键盘移动、右侧编辑详情）。
   - 原详情底部的“选择节点 → 交给节点…”替换为单一直观的 **「进入执行会话」** 按钮：点击后直接切换到该 Issue 的执行工作视图并聚焦输入框。
4. **文档库视图**（选中左侧 `📄 文档库` 时）：
   - 全宽渲染现有的三栏 Markdown 文档工作区（文件夹树 + 阅读/自动保存编辑区 + 大纲与双向引用栏）。点击文档或 Issue 中的 `@` 引用或反向引用（含会话消息反向引用），直接定位跳转到目标文档、Issue 或对应的会话消息位置。

---

### 5.2 领域模型、存储 Schema 与清理策略（路径 2）

#### A. 核心数据结构（前后端统一命名）
- **`SessionDefinition` / `SessionView`**（全面替代 `NodeDefinition` / `NodeView`）：
  ```ts
  export type SessionKind = 'chat' | 'issue' | 'comfy';
  export type SessionStatus =
    | 'idle' | 'starting' | 'running' | 'pausing' | 'resuming'
    | 'paused' | 'queued' | 'blocked' | 'completed';

  export interface SessionDefinition {
    id: string;                      // sessionId
    kind: SessionKind;
    primaryIssueId: string | null;   // kind === 'issue' 时非空且项目内唯一
    name: string;
    instructions: string;
    tools: SessionTool[];
    revision: number;
    model?: string | null;
    reasoningEffort?: string | null;
    skills?: SkillSelection[];
    plugins?: PluginSelection[];
    createdAt: string;
    updatedAt: string;
  }

  export interface SessionView extends SessionDefinition {
    nativeThreadId: string | null;   // 原 threadId，明确区分原生协议线程 ID
    status: SessionStatus;
    historyPending?: boolean;
  }
  ```
- **全面移除的旧工作流与兼容结构**：
  - 删除 `WorkflowEdge`、`EdgeLayout`、`EdgeAnchor`、`EdgeRoute`、`WorkflowGroup`、`HandoffView`、`MessageSummary`、`MessageReceipt`、`SendMessageInput`、`WorkflowEditInput`、`HumanReviewPolicy`、`ReviewCheckpoint`、`ReviewDependency`、`BuiltinTemplateId`（4 种工作流模板）、`TemplateSetupProgress` / `TemplateSetupReport`。
  - `ProjectSnapshot` 移除 `nodes`、`archivedNodes`、`edges`、`groups`、`edgeLayouts`、`handoffs`、`messages`、`reviewPolicy`、`resumeNodeIds`、`templateSetup`；统一为 `sessions`、`tasks`、`activities`、`conversation`、`requests`、`humanReviews`、`managementRevision`（停止/暂停/恢复全面改为单会话作用域，移除项目级批量 `resumeNodeIds`）**[工程决策]**。
  - `TaskView`、`ConversationEntry`、`PendingNativeRequest`、`Activity`、`HumanReviewView`、`PanelSnapshot`、`PanelCommand` 中的 `nodeId` 全部重命名为 `sessionId`；`TaskView` 移除 `incomingMessageId`、`reviewDependencies` 及 `waiting_source` 状态。
  - `HumanReviewView` 移除跨节点 `checkpointId`、`checkpointRevision`、`upstreamDependencies`，同时完整保留现有的**双模式单会话交互**（`kind: 'review' | 'question'`）：`question` 模式用于结构化选项/自由文本提问回答；`review` 模式用于冻结文件/工作项 `bundleHash` 并执行 `approved` / `changes_requested` / `withdraw_review` 及同会话版本替换（通过可选 `reviewKey?: string` 替代原 `checkpointId` 标识同一核对主题的版本演进）**[工程决策]**。
  - `ProjectItem` 清理旧 `todo` 历史兼容层：`ItemKind` 仅保留 `'issue' | 'document'`，移除 `'todo'`、`legacyTodoType`、`primary_todo_id`（`WorkContext` 统一为 `{ primaryIssueId?: string | null; references: ItemReference[] }`）；`ownerId` 校验收敛为 `null | 'user' | 'agent'`。**[工程决策]**

#### B. MCP 工具目录收敛
- 普通项目会话允许的 `SESSION_TOOLS` 固定为：
  - `get_project_context`：返回项目基本信息、当前会话身份（若为 Issue 会话则附带绑定 Issue 的编号、标题、状态、正文与验收说明）、项目活跃 Issue 概览与文档路径列表（不再返回任何节点与连线拓扑）。
  - `search_project_items`、`get_project_item`、`update_project_item`：读写项目内 Issue 与文档，记录操作者 `{ kind: 'session', sessionId, taskId, nativeThreadId, turnId, callId }`。
  - `request_review`、`get_review`：在当前会话内提交需要人工审批的材料（`kind: 'review'`，可选 `review_key` 关联同主题新版核对）或提问（`kind: 'question'`）并读取结果，无跨会话检查点依赖 **[工程决策]**。
  - `read_history`：按需读取本项目内的会话历史记录（查询参数 `node_id` 升级为 `session_id`）。
- 彻底移除动态生成的 `edge_*` 工具以及 `handoff`、`send_message`、`get_delivery`、`complete_task`、`update_workflow`。
- `ComfyUI` 项目会话（`kind === 'comfy'`, `id === 'comfy-assistant'`）额外保留 `COMFY_TOOLS`。

#### C. IPC 命令与桌面壳层协议重构
- 同步更新 `src/shared/types.ts`、`src/shared/commands.ts`、`native/desktop/command-fields.json`、`native/desktop/src/workbench_protocol.rs`、`native/desktop/src/panels.rs` 与 `native/engine/src/commands.rs`：
  - **会话生命周期与配置命令**：
    - `save_session`（新建或修改临时会话 / 更新会话模型与能力配置；字段：`projectId`, `session`）
    - `delete_session`（删除非运行态的临时会话，清理该会话的附件与面板绑定；Issue 关联会话支持清理会话记录而不删除 Issue 本身 **[工程决策]**；字段：`projectId`, `sessionId`）
    - `start` / `send_message`：支持传入 `sessionId`，或对尚未创建会话的 Issue 支持传入 `issueId` 自动原子创建/获取对应的专属 Issue 会话并发送消息 **[工程决策]**（字段：`projectId`, `sessionId?`, `issueId?`, `input` / `instruction`, `mode`, `work_context?`）。
    - `steer_session_message`（替代 `steer_node_message`）
    - `pause_session` / `resume_session` / `stop_session`（单会话级暂停、启用与停止当前会话任务，互不干扰项目内其他并发会话 **[工程决策]**；移除原画布顶栏的项目级批量 `pause` / `resume` / `stop` UI 命令，引擎内部在删除项目或切换全局 Agent 前自动执行安全清理）
    - `reset_sessions`（替代 `reset_workflow`：确认后重置项目下所有会话的原生线程、任务与消息历史，保留项目 Issue 与 Markdown 文档）
    - `catalog`、`read_history`、`chooseAttachments`、`previewAttachment`、`choosePanelFile`、`panel_command`：参数中的 `nodeId` 统一改为 `sessionId`。
  - **移除的旧命令**：`save_node`、`delete_node`、`move_node`、`move_nodes`、`save_edge`、`save_edge_layout`、`delete_edge`、`save_group`、`delete_group`、`save_review_policy`、`configure_template`、`template_setup`、`reset_workflow`、`pause`、`resume`、`stop`、`pause_node`、`resume_node`、`steer_node_message`、`create_demo`。

#### D. 历史数据直接清理机制
- 新版本引擎统一使用 `.mixcat/state/project.sqlite`（`schema_version = 1`）存储项目会话状态，项目管理项存储于新结构中。
- **自动清理边界（安全且彻底）**：
  - 当引擎启动遍历 `.runtime/client/projects.json` 或对某项目目录执行打开/创建时，若发现该项目目录下存在旧版 `.mixcat/state/workflow.sqlite`（或不存在新版 `project.sqlite`）：
    1. 仅清理该项目 `.mixcat/` 内部子目录中的旧工作流与旧项目项运行时状态（包括 `.mixcat/state/workflow.sqlite*`、`.mixcat/read-snapshots/`、旧节点附件缓存 `.mixcat/attachments/`、旧 `.mixcat/items/` 等旧运行时元数据；若包含 `.mixcat/comfy/` 或 `.mixcat/canvases/` 则予以保留以免误清独立画布/Comfy 资产 **[工程决策]**）。
    2. **绝不删除或修改** `.mixcat/` 以外的任何用户文件（包括源码、`.git`、以及项目内的全部 `.md` / `.markdown` 文档文件）。
    3. 立即在原项目路径下用原有项目名称初始化全新的 `project.sqlite`（`schema_version = 1`）：
       - 普通项目：创建 1 个 `默认会话`（`kind: "chat"`），并重新扫描纳管项目目录内现有的 Markdown 文档，使用户已注册的项目打开即可按全新工作区直接使用，不会报错变灰。
       - ComfyUI 项目（原状态 `template === "comfyui"` 或存在 `.mixcat/comfy/state.sqlite`）：保留原 `project.id` 与 `template: "comfyui"`（确保 `.mixcat/comfy/state.sqlite` 的 `project_id` 校验不失效），初始化固定的 `comfy-assistant` 会话（`kind: "comfy"`）并扫描纳管现有 Markdown 文档 **[工程决策]**。

---

## 6. 留给实施阶段（Builder）自主决定的工程细节

以下细节不影响核心产品形态，交由实施计划与编码阶段按仓库代码规范就地决策：

1. **组件拆分与样式组织**：新项目侧边栏组件（如 `ProjectSidebarNav.tsx`）、Issue 顶部上下文条与侧滑详情面板（如 `IssueSessionWorkspace.tsx`）的具体文件拆分与 CSS 类名设计，保持单文件低于 800 行软上限并复用现有主题变量（`light` / `dark` / `violet`）。
2. **前端依赖清理**：核对引用后决定是否从 `package.json` 与 `src/renderer/main.tsx` 移除 `@xyflow/react`（若其他模块如笔记脑图仍使用 `@xyflow/react`，则仅从项目工作台移除；若已无任何模块使用则一并卸载）。
3. **Issue 会话系统提示词格式**：向 Issue 专属会话注入 `@I-编号` 标题、正文与验收条件时的具体提示词排版模板，以清晰简洁、不污染用户可见消息文本为准。
4. **测试与桌面验收脚本重写**：删除已废弃的画布排线、正交分组、动态条件边和模板安装测试文件；更新 `tests/` 下前端渲染测试、`native/engine` 集成测试以及 `scripts/verify-rust-desktop.mjs` / `scripts/verify-engine-workbench.mjs` 桌面端到端验收用例，覆盖“临时会话对话 + Issue 专属会话创建与人工核对 + Issue 总表/文档库切换 + 旧 `.mixcat` 状态自动清理初始化”。
