# 旧桌面验收场景存档

这里的文件记录原 Electron 版的操作步骤、界面断言和截图范围，供迁移对照。原运行器依赖已经退休的主进程、预加载脚本和调试接口。需要重现历史场景时，可在迁移前的 Git 版本 `c0e2918` 查看原始目录和依赖。

当前桌面验收由 `node scripts/verify-desktop.mjs` 驱动 Rust 宿主，涵盖 React 工作台输入、设置与项目删除确认、原生文件与网页面板、媒体、画布导出、工作流退出重连和定时任务。测试入口位于 `native/desktop/frontend/verify-*.ts`。历史场景仅作参照。

## 迁移后的验收入口

`node scripts/verify-desktop.mjs` 依次打开真实工作台、接入演练项目、执行关闭与重连。安装版本通过 `node scripts/verify-installed-desktop.mjs --install` 安装并核对，持续集成使用回传的安装路径继续执行相同场景。演练数据位于仓库的 `.runtime/migration-task1/`。

| 原场景 | 现行入口 | 核对内容 |
| --- | --- | --- |
| 工作台、主题设置和项目操作 | `verify-workbench.ts`、`scripts/verify-settings-delete-ui.mjs` | 真实编辑器输入、启动设置读写和失败提示，删除项目路径、取消与确认。使用受控工作台数据 |
| 人工核对、提问 | `acceptance/review.ts` | 节点范围、筛选与键盘、原文、同一命令重试和重复点击、回答草稿、版本变化、批准、撤回、取消等待和焦点 |
| 笔记、共享文档、表格 | `acceptance/notes.ts` | 从界面创建和重新打开笔记，隔离相同编号的笔记与项目文档，核对会话草稿、撤销、表格和换行符，向真实引擎回读 |
| 网页面板、文件、附件和独立画布 | `verify-panels.ts` | 同窗子视图，前进后退，关联脚本，音频解码，原始 MP4 的播放进度，Excalidraw、PNG 和 SVG 导出 |
| 项目、会话、工作流和采集 | `verify-engine-workbench.ts`、`scripts/verify-rust-desktop.mjs lifecycle` | 原版项目读回、真实编辑器发送、工作台退出后连续执行，重开核对任务与定时成果 |
| 协作、指令、回执与历史 | `native/engine/tests/{mcp_workflow,controls,workflow,business}.rs` | 独立引擎进程、原生协议与受控服务 |
| ComfyUI | `native/desktop/src/comfy/tests/`、`scripts/verify-comfy-native-live.ts` | 页面回调、工作区快照、预览、模型和真实键盘验收。真实模型需按维护文档单独运行 |
| BoardUI 设计评审 | `node scripts/boardui-review.mjs --build` 和 `--start` | 在独立原生窗口浏览静态评审目录 |

表内未写明上层目录的前端验收文件位于 `native/desktop/frontend/`。历史稿的逐像素截图、缩放、动效和人工输入条件需要依对应记录单独核对。
