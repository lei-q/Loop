# 给在这个仓库里干活的 agent

## 发版：打 tag 前先改版本号

每次打 `vX.Y.Z` tag 之前，先跑 `sh scripts/bump-version.sh X.Y.Z`，把改动和这次发版的内容一起提交，tag 打在这个提交上，再把 `main` 和 tag 一起推送。脚本改的是 `Cargo.toml`、`package.json`、`agent/package.json`、`src-tauri/tauri.conf.json`、`mobile/src-tauri/tauri.conf.json` 和 `Cargo.lock` 里工作区各 crate 的版本，不提交。

- 不要只打 tag 不改文件：CI 发布时版本号取自 tag 名，但本地和从分支构建的包读的是这些文件。
- 已经推送出去的 tag 不要移动（它会重新触发发布构建）；漏了就在下一个版本里补上。
- 完整步骤、tag 说明会成为更新弹窗里的「更新内容」等细节见 `doc/RELEASE.md`。
