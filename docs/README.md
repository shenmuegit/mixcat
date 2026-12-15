# Mixcat 文档目录

架构设计、功能设计和其他专项设计统一存放在 [设计文档目录](design/README.md)（`docs/design/`）。原型不收录，实施计划与执行记录单独放在 `docs/plans/`。

**从 [客户端功能设计](design/2026-10-19-mixcat-client-functional-design.md) 开始。** 这是正式产品目标的统一入口。根目录已有正式开发版；实际完成范围、验收证据和未验证项以 [当前交付与验收矩阵](design/2026-10-20-delivery-status.md) 为准。文档分别记录已确认行为、原型观察、历史实验和待实施要求，不能将原型测试或方案确认当成正式功能已验收。

## 当前设计与使用入口

当前版本的桌面入口、后台引擎及安装方式见[快速开始](../README.md#快速开始)与[Rust 迁移计划](plans/2026-12-11-mixcat-rust-migration-implementation.md)。下文的 Electron、预加载脚本与业务 Worker 验收记录对应迁移前的开发版。

| 文档 | 用途 |
| --- | --- |
| [当前交付与验收矩阵](design/2026-10-20-delivery-status.md) | 正式开发版的实际完成范围、历史验收证据、发布及未验证边界 |
| [人工核对机制](design/2026-10-22-human-review-design.md) | 六项任务、最终修复复审、真实需求／UI 两次人工决定及产品 API／浏览器验收完成；最后任务核对为零未解决执行，所属实例清理通过，见[实施计划](plans/2026-10-22-human-review-implementation.md)及[最终审计](../.runtime/implementation/human-review-20261022/records/native-completion-audit.json) |
| [客户端功能设计](design/2026-10-19-mixcat-client-functional-design.md) | 目标行为、功能清单、原型观察与正式验收要求 |
| [MCP 协作设计](design/2026-10-21-mcp-collaboration-design.md) | 已实施的指导式条件边、自由消息与回复、协作查询、工作流编辑契约；实际完成范围见交付矩阵 |
| [Web 产品团队工作流与文档协作](design/2026-10-22-web-product-team-workflow.md) | 七类职责、独立架构师与后端、条件边、文档归属及能力组合；早期六会话实测保留为历史证据 |
| [架构可靠性与边界修订](design/2026-10-20-architecture-hardening.md) | 七项审计问题的设计契约、有限权限实验和后续边界；实施证据统一见交付矩阵 |
| [会话工作台专项设计](design/2026-10-19-session-workbench-design.md) | 右键创建、模型与能力选择、条件边、自由会话、历史和工作面板 |
| [节点状态与暂停覆盖](design/2026-10-19-node-controls.md) | 每节点唯一状态、四种控制覆盖、恢复范围与中断竞态 |
| [项目 README](../README.md) | 安装启动、实际操作、运行边界、数据位置和验证命令 |

节点能力选择只增加或激活能力，不限制 Codex 原生能力。普通输入输出自由，节点 cwd 是所属项目目录；旧模板和 MCP 兼容契约不推广为所有消息的固定格式。条件保存编辑及网页文件预览已有正式实现；MCP 的五个核心工具已完成实施，通过节点目录和自然语言条件指导选路，允许向无连线节点发送并记录理由。Web 产品团队模板已用六个真实原生会话完成极小产品开发、回流和验收；用户批准测试项目的具体定义后，七类 planning-with-files 原生 hooks 与多会话计划隔离也已实测。外部浏览器 MCP 调用已有本机证据，面板中的 Agent 浏览器控制桥和 MCP App UI 双向桥仍单独设计或实施，网页预览不代表已保留所有官方宿主功能。

“全部暂停/开启”当前指选定项目内的全部节点。每个节点各自拥有一份多值 `status`，四种操作直接覆盖它；项目汇总状态和暂停时运行名单不构成额外控制锁。空闲节点恢复待命，之后可正常接收新交接。

## 目录分工

| 目录 | 内容 |
| --- | --- |
| `docs/design/` | 架构、功能和专项设计，不放原型。 |
| `docs/plans/` | 历史实施计划与执行记录，不作为另一套产品需求。 |
| [桌面原型历史版本](https://github.com/shenmuegit/mixcat/tree/e9d842bed19be88b3211a731a65f31630c18bae6/prototypes/desktop) | 归档客户端源码、测试和启动配置，供后续设计参考与验证。 |
| `prototypes/ui/` | 静态界面图与渲染源，包括极简和像素风方向。 |
| 现有项目 `.runtime/` 与项目内 `.mixcat/` | 既有运行证据、真实项目数据、会话与登录材料；不随原型源码归档搬迁或清理。 |

## 正式实现计划

首阶段 [Mixcat 桌面客户端实施计划](plans/2026-10-20-mixcat-desktop-implementation.md) 已完成逐任务实现、评审及最终整体复核；实际进度与证据记录在计划、交付矩阵及 `.runtime/implementation/`。`prototypes/` 继续保持归档定位。

新版 [MCP 节点协作实施计划](plans/2026-10-21-mcp-collaboration-implementation.md) 的七个任务已完成逐项实施、评审及最终修复复核。[Web 产品团队模板实施计划](plans/2026-10-22-web-product-team-implementation.md) 已建立；其六节点配置、能力加载、计划绑定和极小产品实测按独立证据验收，不从设计落档或历史 MCP 验收推导完成。

## 历史设计与实施记录

下列文档保留当时的决策依据和执行过程，不是另一套现行需求；与统一功能设计不一致的旧规则不再适用于新会话界面。

| 文档 | 适用范围 |
| --- | --- |
| [最初工作流设计](design/2026-10-19-mixcat-workflow-design.md) | Agent 自主交接、回流及独立审查的初始方案；开头列出已被替代的行为 |
| [最初技术架构](design/2026-10-19-mixcat-technical-architecture.md) | 桌面进程、项目级 Codex、MCP 与持久化边界的决策来源；开头说明当前实现差异 |
| [首版 MVP 实施计划](plans/2026-10-19-mixcat-mvp.md) | 已完成的初始实施检查项与当时的验证结果 |
| [会话工作台实施记录](plans/2026-10-19-session-workbench.md) | 十三项会话扩展的实施结果及仍未完成的宿主桥 |

人工核对增量于 2026-10-24 最终修复后完整回归 **393/393**、聚焦检查 82/82、类型检查／构建退出 0、受控 Electron 1/1 通过；393 取代此前 374／90／376 等阶段数字作为当前完整代码边界。生产 main/preload/worker 两次受控启动、隔离真实模型组合入口、两次真实人工业务决定及真实产品 API／Chromium 结果分层记录于交付矩阵；最终代码复审 READY，最终审计确认零活动／等待／暂停／未知执行、两次决定各一次已完成原 Thread 续接，10 个所属进程退出、4 个所属端口关闭，Task 6／整计划完成。5 个历史失败／重试尝试仍保留。历史节点控制原型曾记录 83/83 项通过，参见 [测试日志](../.runtime/node-controls/tests.log) 与 [桌面记录](../.runtime/node-controls/ui-result.json)，不替代人工核对验收。`.runtime/` 是本机证据目录，不应作为公开产品承诺或推断其他环境具有相同结果。
