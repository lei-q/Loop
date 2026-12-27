# 给在这个仓库里干活的 agent

## 界面设计先走用户路径

更改 LOOP 页面、卡片、表单或交互前，先对照 `doc/UI_SPEC.md` 的 §0 和 §22，走一遍用户从哪里来、要做什么判断、依据是什么、点哪里、如何确认结果以及失败或返回后如何继续。先解决重复选择、找不到下一步、上下文丢失等问题，再决定布局和样式。

高信息密度、低阅读难度。首屏并排呈现判断所需的结论、关键证据和下一步。用合适的可视化表达比较、趋势和进度，保留数字、单位、范围和缺失状态。交付前用实际页面验证主路径、异常与返回路径，并按 §11 验收。

## 更新 SMA 时同步检查 Skills

每次用户要求拉取、更新、替换或升级 SMA，先记录更新前的上游版本和工作区状态，更新后比较新增、修改、删除、重命名的文件。上游有任何差异都要检查对技能的影响，包括脚本之外的公共代码、配置、文档和依赖。若缺少上游旧版本，用上次随 LOOP 分发的文件、清单和技能基线对照，注明无法覆盖的部分。

- 逐项核对入口与复用关系、实际动作、默认参数、取值范围、互斥组合、授权和结果证据。同步更新注册表、执行适配、现有插件 Skills 和手机执行技能的平台参考及案例。优先复用，不按入口重复新建 Skill 或脚本。
- 按 [SMA 更新流程](doc/SMA_INTEGRATION.md#更新时同步技能) 先检查差异，完成核对后再刷新参考与基线，最后在普通模式复验。没有影响技能的变化也要说明判断依据。交付时列出改动、已同步项和未验证项，不把仓库版视作已安装版。

## 引擎：`engine/` 是独立子包

手机操作内核在 `engine/`，从 loop 工程合并进来。它作为独立 Node 进程由宿主启动，两者只用 JSON-RPC 说话（协议在 `engine/src/shared/protocol.ts`，宿主侧在 `crates/loop-core/src/engine_host.rs`）。

- 依赖与构建和 `agent/` 同一套路：`cd engine && pnpm install`，`sh scripts/build-engine.sh` 产出 `src-tauri/binaries/loop-engine-<triple>`（已进 `externalBin`）。
- 改协议的任一侧都要同步另一侧并补测试；弹窗词表在宿主另有 `crates/loop-core/src/popups.rs`。
- 交接细节、已知问题见 `engine/HANDOFF.md`。

## 发版：打 tag 前先改版本号

每次打 `vX.Y.Z` tag 之前，先跑 `sh scripts/bump-version.sh X.Y.Z`，把改动和这次发版的内容一起提交，tag 打在这个提交上，再把 `main` 和 tag 一起推送。脚本改的是 `Cargo.toml`、`package.json`、`agent/package.json`、`engine/package.json`、`src-tauri/tauri.conf.json`、`mobile/src-tauri/tauri.conf.json` 和 `Cargo.lock` 里工作区各 crate 的版本，不提交。

- 不要只打 tag 不改文件：CI 发布时版本号取自 tag 名，但本地和从分支构建的包读的是这些文件。
- 已经推送出去的 tag 不要移动（它会重新触发发布构建）；漏了就在下一个版本里补上。
- 完整步骤、tag 说明会成为更新弹窗里的「更新内容」等细节见 `doc/RELEASE.md`。
