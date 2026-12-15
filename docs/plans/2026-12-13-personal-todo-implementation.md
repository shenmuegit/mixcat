# 个人待办清单实施计划

> 实施时按[仓库交付流程](../../AGENTS.md)逐项勾选。使用 Superpowers 的 `executing-plans` 或 `subagent-driven-development` 执行本计划。

**目标**　无需创建或打开项目，就能在清单、看板和日历中处理同一份个人待办。

**架构**　React 通过现有 `DesktopApi.command` 发出工作台命令。Tauri 将命令转交独立的 `mixcat-engine`，引擎在工作台目录读写 SQLite。三个视图共用返回的记录，筛选、分组和计数由前端计算。

**技术**　2026-12-15 更新，依据 `main` 的 `4d34118`。React、TypeScript、Tauri 3、CEF、Rust 1.95+、`rusqlite`。前端构建和脚本使用 Node.js 24+。下文标明拟新增的文件和接口均为实施建议。

**规格**　[已确认的 B「清单优先」](../design/2026-12-13-personal-todo-design.md)

## 全局约束

- 个人待办归工作台，独立于项目 Issue。Notion 仅作交互参考。
- 默认打开「全部待办」的清单。切换视图保留当前筛选和标题搜索词。
- 只有标题必填。日期按本地自然日计算。优先级和分类各自可选一项或留空。
- 保存成功后再更新各视图。保存失败保留输入并允许重试。
- 开发前核对 `main`，按仓库规则关联 `enhancement` Issue 并建立任务分支。以下命令在仓库根目录执行。

## 审查重点

| 情形 | 应有结果 | 验证任务 |
| --- | --- | --- |
| 没有项目，退出并重启引擎 | 待办仍在，项目列表仍为空 | 1 |
| 新增已写入但界面未收到回执 | 输入保留，重试后仍只有一条 | 1、2 |
| 窗口跨午夜或从休眠恢复 | 到期分组和计数刷新，完成项不计入逾期 | 2 |
| 完成或删除进行中的事项后撤销 | 原 ID、状态、分类和日期全部恢复 | 2 |
| 筛选后拖动同名事项中的一条 | 只改变目标记录的分列字段或日期 | 3、4 |

## Task 1 · 让空工作台也能读写待办

**接口**　在拟新增的 `src/shared/personal-todos.ts` 定义以下类型。在 `src/shared/types.ts` 的 `AppCommand` 中加入下表三项，在 `AppReply` 增加可选的 `personalTodos?: PersonalTodo[]`。三项命令成功时均返回完整列表和原有的 `snapshot`。

```ts
export type PersonalTodo = {
  id: string; title: string; status: 'todo' | 'doing' | 'done';
  dueDate: string | null; priority: 'P0' | 'P1' | 'P2' | null;
  category: '工作' | '学习' | '日常' | null;
};
```

| 拟新增的命令 | 参数 | `native/desktop/command-fields.json` 顶层字段 |
| --- | --- | --- |
| `get_personal_todos` | 无 | `["type"]` |
| `save_personal_todo` | `item: PersonalTodo` | `["item","type"]` |
| `delete_personal_todo` | `id: string` | `["id","type"]` |

- [ ] 在 `native/engine/tests/content.rs` 新增 `personal_todos_reopen_without_a_project`，复用该文件的 `dir`、`ok` 和 `support::Engine`。用不同请求 ID 保存同一事项，再以原目录重启测试引擎。

```rust
let root = dir();
let engine = Engine::start(&root);
let item = json!({"id":"one","title":"整理例会提纲","status":"todo",
                  "dueDate":null,"priority":null,"category":null});
let save = json!({"type":"save_personal_todo","item":item});
ok(&engine, "save", save.clone());
ok(&engine, "retry", save);
drop(engine);
let reopened = Engine::start(&root);
let reply = ok(&reopened, "list", json!({"type":"get_personal_todos"}));
assert_eq!(reply["snapshot"]["projects"], json!([]));
assert_eq!(reply["personalTodos"], json!([item]));
let removed = ok(&reopened, "remove", json!({"type":"delete_personal_todo","id":"one"}));
assert_eq!(removed["personalTodos"], json!([]));
```

- [ ] 运行 `cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test content personal_todos_reopen_without_a_project`。确认现有引擎因缺少工作台级待办分支而失败。
- [ ] 在 `native/engine/src/main.rs` 注册拟新增的 `native/engine/src/personal_todos.rs`。参照 `native/engine/src/notes.rs` 实现 `command(workbench: &Path, command: &Value) -> Result<Value, String>`，沿用 `paths::check_root`、`paths::check_path` 和 `files::database_paths`。拟在工作台的 `.mixcat/todos/todos.sqlite` 按事项 ID 写入或更新。日期保存为 `YYYY-MM-DD` 或 `null`。
- [ ] 在 `native/engine/src/commands.rs` 的 `Dispatcher::apply` 中，紧邻笔记分支、读取 `projectId` 之前处理三项命令。传入 `&self.root`，给返回值补上 `self.snapshot(None)`，保持当前项目选择。
- [ ] 在 `tests/engine-workbench-bridge.test.ts` 用 `createDesktopApi` 验证三种命令原样转发，断言 `assert.deepEqual(calls, requests)`。先扩展 TS 类型，运行下方前端测试，确认 `tests/desktop-commands.test.ts` 报出缺失字段，再按表更新字段清单。沿用 `src/renderer/desktop-api.ts` 的 `engine_command` 及 `native/desktop/src/workbench_protocol.rs` 的现有检查。
- [ ] 下列检查通过后，定向提交本项文件。

```powershell
cargo test --locked --manifest-path native/Cargo.toml -p mixcat-engine --test content
./scripts/dev.ps1 test tests/desktop-commands.test.ts tests/engine-workbench-bridge.test.ts
```

## Task 2 · 打开清单，快速记录、编辑和撤销

**前端**　修改 `src/renderer/App.tsx`、`src/renderer/PixelIcon.tsx` 和 `src/renderer/WorkspaceNavigation.css`。拟新增 `src/renderer/PersonalTodos.tsx`、`src/renderer/PersonalTodos.css` 和 `src/renderer/personal-todo-list.ts`。沿用 `Notes` 的 `active`、`sidebar`、`obscured` 和 `execute` 参数，在组件中引入样式。三种视图共用 `save(item: PersonalTodo): Promise<void>`。

- [ ] 拟新增 `tests/personal-todos.test.ts`，覆盖「跨日重分组且完成项不计入逾期」和「同日按优先级排序」。先运行 `./scripts/dev.ps1 test tests/personal-todos.test.ts`，确认分组函数尚未实现。

```ts
const t: PersonalTodo = { id: 'one', title: '整理例会提纲', status: 'doing',
  dueDate: '2026-12-15', priority: null, category: '工作' };
assert.deepEqual([...groupTodos([t], '2026-12-15').keys()], ['今日到期']);
assert.deepEqual([...groupTodos([t], '2026-12-16').keys()], ['已逾期']);
assert.equal(groupTodos([{ ...t, status: 'done' }], '2026-12-16').size, 0);
const rows = ([null, 'P2', 'P0', 'P1'] as const).map((priority, i) => ({ ...t, id: String(i), priority }));
assert.deepEqual(groupTodos(rows, t.dueDate!).get('今日到期')?.map(x => x.priority), ['P0', 'P1', 'P2', null]);
```

- [ ] 在 `personal-todo-list.ts` 实现 `groupTodos(items: PersonalTodo[], today: string): Map<string, PersonalTodo[]>`。按已逾期、今日到期、接下来、无截止日期排列，隐藏空组。组内先按日期升序，再按 P0、P1、P2、未设置排列。模拟跨日、休眠恢复和重新进入，核对本地日期、分组和计数一起更新。
- [ ] 先在 `tests/pixel-icons.test.ts` 和 `tests/settings-delete-renderer.test.ts` 把导航断言改为七个不同的 24px 像素图标。确认缺少新入口后，在信息流和笔记之间加入「待办」，接入 `goSection` 和已有侧栏抽屉。
- [ ] 清单每行按完成框、标题、分类、优先级、状态、截止日期排列，分组可折叠。侧栏显示四个范围、分类和计数。「已完成」单独列出完成项。复用 `SearchField` 和 `Dialog` 做标题搜索和编辑。
- [ ] 回车快速新增默认「未开始」。在「全部待办」下留空日期，在今日或指定日期下带入日期，在分类下带入分类。首次提交生成事项 ID，重试沿用该 ID。通过 `execute(command, undefined, { handleFailure: 'caller' })` 在原输入处呈现错误。
- [ ] 勾选即完成，从未完成计数中扣除。支持从「已完成」恢复、在编辑框中删除。撤销完成或删除时按原 ID 保存操作前的那条记录，核对「进行中、工作、今天」全部恢复。

**桌面验收**　拟新增 `native/desktop/frontend/acceptance/personal-todos.ts`，参照同目录的 `notes.ts`，通过实际界面操作并用 `api.command` 回读引擎数据。任务 3 和 4 继续扩展同一验收文件。

- [ ] 在 `native/desktop/frontend/verify-engine-workbench.ts` 接入 `verifyPersonalTodos(api: DesktopApi, step: 'open' | 'reopen'): Promise<{ id: string, ok: true }>`。在 `!phase` 的面板验收后执行首开操作，在 `phase === 'notes'` 的笔记验收后执行重开操作。结果写入返回对象的 `personalTodos` 字段。
- [ ] 在 `scripts/verify-engine-workbench.mjs` 断言两次 `frontend.personalTodos.ok` 为真且事项 ID 一致。首开创建并完成测试事项，重开后从「已完成」找到它。该脚本保持同一引擎运行且预置项目。空工作台和引擎重启由任务 1 验证。
- [ ] 只在验收工作台内分别模拟保存前失败、真实写入后丢失回执。每次恢复原调用再重试，核对输入仍在且同一 ID 只出现一次。用 `finally` 恢复测试替换。核对撤销前后原记录一致。
- [ ] 运行下列命令。先确认新断言能发现入口或回执缺失，再确认清单、图标和桌面验收通过，提交本项文件。后两项任务每次改动界面后都重新构建并运行同一桌面验收。

```powershell
./scripts/dev.ps1 test tests/personal-todos.test.ts tests/pixel-icons.test.ts tests/settings-delete-renderer.test.ts
./scripts/dev.ps1 typecheck
./scripts/dev.ps1 build
node scripts/verify-engine-workbench.mjs
```

## Task 3 · 按优先级和状态整理看板

**文件与接口**　修改 `src/renderer/PersonalTodos.tsx`、`src/renderer/PersonalTodos.css` 及任务 2 的桌面验收文件。切换视图沿用同一个搜索词、筛选范围和保存操作。

- [ ] 先创建两条「整理例会提纲」，分类分别为工作和学习。选「工作」、搜索「例会」并切换到看板，确认只显示工作项。把该卡片从「未设置」拖到 P1，按 ID 回读，预期 `after` 等于 `{ ...before, priority: 'P1' }`，同名学习项不变。
- [ ] 运行桌面验收，确认缺少看板。实现优先级和状态两种分列，保留「未设置」优先级列。「全部待办」的状态看板显示未开始、进行中、完成三列。拖动只写回当前分列字段。
- [ ] 拖入完成列，核对未完成计数减一，拖回进行中后计数恢复。重建并复跑桌面验收，通过后提交本项文件。

## Task 4 · 用月历安排日期

**文件与接口**　沿用任务 3 的文件。侧栏小月历和主区月历按同一条待办的 `dueDate` 展示。

- [ ] 先测从小月历选一天新增、月历空白日新建及跨月拖动。按 ID 回读应得到 `{ ...before, dueDate: tomorrow }`。运行桌面验收，确认缺少月历。
- [ ] 实现月份切换、指定日期筛选、日期预填和拖动改期。无日期事项保留在清单和看板中。保存后重新计算分组和计数。
- [ ] 按规格复跑三条验收示例，补测清空日期、取消编辑和搜索后切换视图。重建并复跑桌面验收，通过后提交本项文件。

## 交付核对

```powershell
./scripts/dev.ps1 typecheck
./scripts/dev.ps1 test
cargo test --locked --manifest-path native/Cargo.toml --workspace
./scripts/dev.ps1 build
node scripts/verify-desktop.mjs
```

- [ ] 核对完整测试和桌面验收报告。`verify-desktop.mjs` 应依次通过前端、连接真实引擎的工作台和生命周期验证。分别在 1460 × 960、1100 × 720 下检查侧栏或抽屉、清单、看板和日期格的显示与实际操作。失败项与基线对照，记录真实结果。
- [ ] 完成独立审查、PR、检查与合并。保护未完成工作，按最终 `main` 运行 `./scripts/dev.ps1 start`。核对 `mixcat-desktop` 的进程路径、启动时间和 `.runtime/client/desktop/logs/desktop.log` 中最新的 `desktop ready pid=… chromium=…`。确认连接的 `mixcat-engine` 也包含本次改动，再验证正式客户端的待办入口和保存结果。
