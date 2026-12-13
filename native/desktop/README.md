# Mixcat 候选桌面宿主

此入口加载正式的 `src/renderer/main.tsx`。基础前端验证使用受控的 `DesktopApi` 项目快照。连接独立 Rust 引擎时，项目列表、所选项目、普通节点任务及命令回执来自引擎。工作台订阅引擎的状态更新，启动、发送消息、暂停、继续和停止经原生桌面桥传递。本阶段的信息流使用空快照。

本次执行入口接入普通文本节点。引擎根据项目的节点配置核验任务，工作台关闭后继续处理已经受理的任务。引擎连接凭据交给原生宿主，页面通过绑定工作台来源的命令接口读取状态和发送操作。

在 Windows 或 macOS 的项目根目录运行。环境需有仓库要求的 Node.js、Rust 1.95 或更高版本、相应平台的 C++ 工具链、CMake 和 Ninja。[CEF 构建说明](https://v3.tauri.app/develop/cef/)

```sh
npm ci
node scripts/verify-rust-desktop.mjs build
node scripts/verify-rust-desktop.mjs frontend
```

验证程序打开工作台，选中项目，找到会话节点，并在现有 CodeMirror 编辑器写入、回读和清空验证文本。窗口关闭后再次启动，核对两个进程的退出状态及运行中的 Chromium 版本。Windows 启动 Release 可执行文件，macOS 启动候选应用包内的可执行文件。

每个平台的结果位于 `.runtime/migration-task1/evidence/frontend.json`。GitHub Actions 在两端验证通过后比较完整 Chromium 版本。

已有项目的集成验证使用 `node scripts/verify-engine-workbench.mjs`。先将 `mixcat-engine` 构建到与上述桌面程序相同的 Release 产物目录。验证程序用旧版创建项目数据、启动引擎，顺序打开和重开一个桌面客户端。页面核对项目和节点，快照接口核对任务标识和会话正文。随后从工作台的消息编辑器发起受控原生任务，在执行中退出桌面，等待后台完成后重开，核对同一任务、Thread、Turn 和界面中的输出正文。记录位于 `.runtime/migration-task1/engine-workbench/`。
