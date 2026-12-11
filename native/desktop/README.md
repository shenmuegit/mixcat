# Mixcat 候选桌面宿主

此入口用于验证 Tauri 3 + CEF 对现有 React 工作台的支持。页面加载正式的 `src/renderer/main.tsx`，使用受控的 `DesktopApi` 项目快照。独立业务引擎由后续迁移任务接入。

在 Windows 或 macOS 的项目根目录运行。环境需有仓库要求的 Node.js、Rust 1.95 或更高版本、相应平台的 C++ 工具链、CMake 和 Ninja。[CEF 构建说明](https://v3.tauri.app/develop/cef/)

```sh
npm ci
node scripts/verify-rust-desktop.mjs build
node scripts/verify-rust-desktop.mjs frontend
```

验证程序打开工作台，选中项目，找到会话节点，并在现有 CodeMirror 编辑器写入、回读和清空验证文本。窗口关闭后再次启动，核对两个进程的退出状态及运行中的 Chromium 版本。Windows 启动 Release 可执行文件，macOS 启动候选应用包内的可执行文件。

每个平台的结果位于 `.runtime/migration-task1/evidence/frontend.json`。GitHub Actions 在两端验证通过后比较完整 Chromium 版本。
