# Mixcat 像素图标与动效实施计划

> **并行执行**　使用 Superpowers 的 `dispatching-parallel-agents` 处理可独立验收的界面，按 `test-driven-development` 记录每个功能的红绿验证。合并前由独立审阅者核对规范和验收条件。

**目标**　在正式 Mixcat 的全局导航、工作流、节点会话和信息流交付 PX-001–024 与 PX-T01–T05。

**架构**　将图形统一放入渲染器的 `PixelIcon`，在现有按钮、状态槽和回执位置接入。每个入口保持自己的应用状态和交互，动效取真实事件及前景资格。

**技术**　React、CSS、React Flow、Electron、原生桌面桥接、既有测试夹具。

**规格**　[像素图标与动效](../design/2026-12-04-mixcat-pixel-icons-motion.md) · [Issue #482](https://github.com/shenmuegit/mixcat/issues/482) · 基线 `b73614b`

## 共用要求

- 24、16、14、12 px 的图形在各自整数网格描画，保留原控件语义及布局盒。
- 颜色由浅色、暗色、霓光和强制颜色规则提供，减少动态时直接呈现终帧。
- 仅真实状态变化和已回执的操作触发一次性动效。补读和隐藏页面直接呈现终态。
- 页面级前景资格约束画布一次性反馈。会话活动循环沿用连接及已确认轮次。
- 所用社区素材清单和完整 MIT 通知随正式客户端打包。

## 重点回归

| 情形 | 验证 |
| --- | --- |
| 在已有选中项按按钮或仅用 Tab 移焦 | 任务 2 检查选中角与焦点独立，入口激活仍只发生一次 |
| 后台、补读或被浮层遮挡期间终止或核对 | 任务 3 检查回到前景直接展示现有终态 |
| 连续复制、三张通知、窄 ComfyUI 底栏 | 任务 4 检查按原身份归并、键盘和实际点击位置 |
| 原生附件回执先于焦点恢复，或回执前离开原会话 | 任务 5 检查能看到本次真实回执，旧记录按终态显示 |
| 180 px 左抽屉的悬停、方向键与明细关闭 | 任务 2 检查临时读数、真实选中与返回焦点 |

## 1 图形与来源 · PX-001–003、PX-T01

- [x] 创建 `tests/pixel-icons.test.ts`，测试六个 24 px 图标及 16、14、12 px 的实际尺寸、几何属性与资源来源。运行 `node --import tsx --test tests/pixel-icons.test.ts`，确认新增组件缺失。
- [x] 新增 `src/renderer/PixelIcon.tsx`。公开 `PixelIcon({ name, className? })`，图形名确定网格、尺寸与形状。六个竖栏名为 `folder`、`article`、`note`、`image`、`book`、`sliders`。小图形使用 `folder-small`、`drawer`、`drawer-open`、`copy`、`check`、`flag`、`clock`、`pause`、`alert`、`idle`、`arrow-up`、`arrow-down`、`arrow-right` 和 `plus`。
- [x] 在 `public/licenses/Pixelarticons.txt` 写入固定上游快照的完整许可，在组件内注记对应资产路径。复跑单测。

## 2 导航、项目与日期对比 · PX-004–012、PX-024

- [x] 新建 `tests/pixel-navigation-electron.mjs`，通过项目和信息流真实入口检验六个竖栏图形、抽屉图形、项目图形及日期的键盘与鼠标状态。对基线运行新增专项并确认缺失图形或折角。
- [x] 修改 `src/renderer/App.tsx` 与 `WorkspaceNavigation.css`，按原按钮盒与模块身份展示图形，选中角只在新的模块进入当前项时播放，折角保持终态。项目列表使用 14 px 文件夹，卡片使用 24 px 文件夹。左抽屉按钮使用一对 16 px 分栏图形。
- [x] 修改 `FeedExecutionComparison.tsx`、`FeedExecutionComparison.css`，由选中日期显示两枚像素角，悬停读取对应数据，点击打开本周与上周明细。复跑专项与现有导航、主题、信息流对比测试。

## 3 工作流状态 · PX-013–017、PX-T02、PX-T03

- [x] 新建 `tests/pixel-workflow-electron.mjs`。对照真实路径测量节点、把手和状态，核对主选、运行、完成、停用、未决核对及后台更新。对基线验证缺失预期的状态图形。
- [x] 新增 `src/renderer/PixelNodeStatus.tsx` 与 `PixelNodeStatus.css`，提供 `PixelNodeStatus({ value, motion? })`。`value` 使用 `NodeStatus`，`motion` 为 `running | completed | live` 的可选值。稳定图形使用固定 12 px 槽，动作从现有通路传入。
- [x] 在 `Workbench.tsx`、`WorkbenchChrome.css` 接入画布选中角和首次状态变化，满足当前项目工作流可见、窗口前景及可用状态来源。核对旗使用已有按钮和有效的未决项集合。
- [x] 在 `SessionPane.tsx` 接入静态标题图形和 900 ms 活动灯。只在现有 `foregroundActivity` 条件下提供 `live`。将状态样式引入正式入口 `main.tsx`。复验节点控制、接续、几何及减弱动态。

## 4 消息复制与返回最新 · PX-021–023

- [x] 扩展 `tests/copy-notice-placement-electron.mjs` 或配套通知专项，检验实际消息复制、像素图形终态、重复回执和原生底栏的命中，先对现有构建确认缺失。
- [x] 在 `Conversation.tsx`、`ConversationPixel.css` 接入 14 px 图形和返回最新的 120 ms 局部反馈，使用已有原消息和焦点路径。
- [x] 在 `CopyNoticeStack.tsx`、`CopyNoticeStack.css` 接入 16 px 固定图形槽和 160 ms 纸片成勾。新成功回执播放一次，失败显示静态方框感叹号。用原通知生命周期与重排逻辑。复跑复制反馈和窄窗通知专项。

## 5 会话发送、引导与附件 · PX-018–020

- [x] 扩展 `tests/node-composer-keyboard-electron.mjs`，通过真实编辑器、队列和原生文件选择回执验证图形和确认时序。基线应缺失新增反馈。
- [x] 在 `SessionPane.tsx`、`SessionMessageQueue.tsx`、`SessionPane.css` 使用固定槽表达发送、等待和引导。只有新入队消息获得等待图形的 140 ms 反馈，正在引导与待核对继续读取原状态。
- [x] 将真实新增附件与当前选择操作、节点会话和恢复前景组合核对，以 140 ms 两格反馈呈现。复验输入法、失败、重复提交、晚恢复焦点和切换节点。

## 6 集成与交付 · PX-T04、PX-T05

- [x] 正式构建执行相关 Electron 专项和现有 BoardUI 对应验收。覆盖三主题、强制颜色、减少动态、代表尺寸、125% 缩放、键盘和输入法。
- [x] 以 Impeccable 审看实际渲染，并执行变更目标检测。用 GitNexus 和双轴审阅检查正式入口接线及影响。
- [x] 完成类型检查与完整测试，记录逐项测试、实拍截图和动效帧。
- [x] 在 [PR #483](https://github.com/shenmuegit/mixcat/pull/483) 合并 #482。提交 `7ceb32f` 的正式构建已启动，核实了可执行路径、进程时间和 `desktop ready`。

## 7 全量复核

[Issue #484](https://github.com/shenmuegit/mixcat/issues/484) 记录整份规格的复核缺口。复现覆盖三主题首帧的图标对比和图标间距、同一快照批次的实际任务完成、引导按压与等待、附件晚回执、手动滚回最新以及复制通知归属与归焦。验收入口使用 `tests/pixel-navigation-electron.mjs`、`tests/pixel-workflow-electron.mjs`、`tests/node-composer-keyboard-electron.mjs`、`tests/pixel-attachment-navigation-electron.mjs`、`tests/node-latest-electron.mjs` 与 `tests/session-copy-scopes-electron.mjs`。
