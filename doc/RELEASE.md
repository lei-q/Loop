# 发版与自动更新

## 怎么发一个新版本

调试台「保存并生效」写入 `shared/loop-prompts.json`。发版前核对文件差异，将它与对应的模板源码放进同一提交。Agent、手机引擎和桌面端构建会内嵌该文件。模板原文发生变化时旧覆盖会暂停，请在调试台核对「需核对」条目。本机请求和恢复记录不进入安装包。

```bash
sh scripts/bump-version.sh 0.2.0     # 把版本号写进 Cargo.toml、package.json、agent/package.json、两个 tauri.conf.json 和 Cargo.lock
git add shared/loop-prompts.json      # 带上本次验证的提示词
git commit -am "chore: 0.2.0"        # 版本号和这次发版的改动在 tag 指向的提交里，检出 tag 看到的版本号就是它的名字
git tag -a v0.2.0 -m "修复手机画面黑屏；新增空间与可用技能"
git push origin main v0.2.0
```

**每次打 tag 都先改版本号**，不要只打 tag：CI 发布时版本号取自 tag 名，但从分支构建的包（本地、`workflow_dispatch`）读的是这些文件里的版本，文件不改就一直显示旧版本。tag 说明会成为用户更新弹窗里的「更新内容」。推送后：

1. **GitHub Actions**（`.github/workflows/release.yml`，约 30 分钟）：构建 mac（arm64、x64）和 Windows（x64、arm64）的安装包和签名更新包，生成 `latest.json`，发布到公开仓库 [lei-q/loop-releases](https://github.com/lei-q/loop-releases)。
2. **Gitee**：源码仓库 `callfans/Loop` 从 GitHub 自动同步，同一个 tag 触发 Gitee Go 流水线 `.workflow/release.yml`。它等 GitHub 发布完成，把所有文件搬到公开仓库 `callfans/loop-releases` 的同名发行版，并提交指向 Gitee 下载地址的 `latest.json`。

源码仓库保持私有，用户只从两个公开的发布仓库下载。

## 用户那边

- 启动 1 分钟后检查一次，之后每 12 小时一次（每天两次）；设置 → 更新 →「检查更新」可以手动检查。
- 本机公网 IP 在中国大陆 → 先查 Gitee，否则先查 GitHub；第一个失败自动换另一个。查不到 IP 时按时区判断。
- 发现新版本：弹窗显示版本号和更新内容，顶栏出现「新版本」按钮。点「更新」→ 后台下载（校验签名）→ 等所有手机都没有任务、也没人接管时静默安装 → 自动重启。点「以后再说」不会再弹，顶栏按钮还在。
- 开发版（`pnpm tauri dev`）不检查更新。

## 一次性设置（需要你来做）

**1. 更新签名密钥**：已生成在 `~/.loop-keys/updater.key`（私钥，不要提交、不要丢；丢了以后的更新老版本就装不上了）。公钥在 `src-tauri/updater.pub`，已编译进应用。备份私钥到密码管理器。

**2. GitHub 源码仓库 lei-q/Loop 的 Secrets**（Settings → Secrets and variables → Actions）：

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY -R lei-q/Loop < ~/.loop-keys/updater.key
```

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R lei-q/Loop --body ""
```

`RELEASES_TOKEN`：在 GitHub → Settings → Developer settings → Fine-grained tokens 新建，仓库只选 `lei-q/loop-releases`，权限 Contents: Read and write。

```bash
gh secret set RELEASES_TOKEN -R lei-q/Loop
```

**3. Gitee**：
- 新建**公开**仓库 `callfans/loop-releases`，勾选「使用 Readme 文件初始化」（要有 master 分支）。
- 在 `callfans/Loop` 开通 Gitee Go 流水线，它会读取 `.workflow/release.yml`。
- 流水线的环境变量里添加私密变量 `LOOP_GITEE_TOKEN`（Gitee 不允许变量名以 `GITEE_` 开头）：Gitee → 设置 → 私人令牌，勾选 `projects`。

## 在一台 Windows 电脑上发 Windows 版

GitHub 托管的 Windows 构建机不可用时（账单被拦），用一台自己的 Windows 电脑：拉源码，跑一个脚本，它会构建、签名、发布到 GitHub 和 Gitee。macOS 的文件不受影响。

**一次性准备**

| 要装的 | 怎么装 |
|---|---|
| Git、Node 24 | `winget install Git.Git`、`winget install OpenJS.NodeJS` |
| Rust（msvc） | `winget install Rustlang.Rustup`，然后 `rustup default stable-x86_64-pc-windows-msvc` |
| Visual Studio 生成工具 | 安装「使用 C++ 的桌面开发」；要编 arm64 的话再加单个组件「MSVC ARM64 生成工具」 |
| GitHub CLI | `winget install GitHub.cli`，然后 `gh auth login`（账号要能写 `lei-q/loop-releases`），或设置环境变量 `GH_TOKEN` |
| pnpm、bun | 脚本缺了会自动用 npm 装 |

两样密钥要自己带过去（不要提交，不要发聊天工具）：

- **更新签名私钥**：把 Mac 上的 `~/.loop-keys/updater.key`（和 `updater.key.pub`）拷到 Windows 的 `%USERPROFILE%\.loop-keys\`。脚本会核对它和 `src-tauri/updater.pub` 是一对，不是一对就停下来，免得发出已安装的 Loop 拒绝接受的更新包。
- **Gitee 令牌**：设环境变量 `LOOP_GITEE_TOKEN`，或写进源码根目录的 `.env`（已被 git 忽略）一行 `LOOP_GITEE_TOKEN=…`。`GH_TOKEN` 也可以这样放。

**每次发版**

先让 Mac 把这个版本发完（打 tag，CI 跑完，`sh scripts/gitee-sync.sh <tag>`），再在 Windows 上：

```bash
git pull --tags
scripts\release-windows.cmd -Tag v0.1.11
```

脚本依次做：检查环境 → 构建模型进程 → 构建并签名安装包 → 上传到 GitHub 发行版 → 把 Windows 的条目并进 `latest.json`（保留 Mac 的）→ 同步到 Gitee。第一次编译 Rust 要 20–40 分钟，之后增量构建快很多。产物和 `notes.md`、`latest.json` 都在 `%USERPROFILE%\loop-release\<tag>`。

| 参数 | 作用 |
|---|---|
| `-Tag v0.1.11` | 要发的版本；不写则取 HEAD 上的 tag，再不行取最新的 tag。当前提交不是这个 tag 时，工作区干净会自动切过去，否则报错 |
| `-Arch x64,arm64` | 默认只编 x64 |
| `-SkipBuild` | 不构建，用上次的文件重新上传（上传失败、或 Mac 后来重写了 `latest.json` 时用） |
| `-NoGitHub` / `-NoGitee` | 只发其中一边 |
| `-KeyFile 路径` | 私钥不在默认位置时 |
| `-Mirror` | 国内网络：npm 走 npmmirror，rustup 走 rsproxy（crates 已在 `.cargo/config.toml` 里走 rsproxy） |

脚本可以重复跑：GitHub 上同名文件会覆盖，Gitee 上已有的文件会跳过。

**常见问题**

- 先发 Windows、后发 Mac：Mac 的 CI 发布时会用只含 Mac 的 `latest.json` 覆盖 GitHub 上的，Windows 用户就收不到更新了。这时再跑一次 `scripts\release-windows.cmd -Tag <tag> -SkipBuild`。
- 构建卡在下载 NSIS / WiX：Tauri 要从 GitHub 下载它们，网络不通就卡住。换个网络，或提前手动装好。
- MSI 失败：WiX 3 需要 Windows 功能里的「VBScript」。arm64 不出 MSI。
- 安装包是未签名的 Windows 程序，用户首次运行会看到 SmartScreen 提示。这和更新签名无关。

## 手动补发到 Gitee

流水线失败或想重新搬运时，在本机：

```bash
LOOP_GITEE_TOKEN=你的令牌 node scripts/gitee-release.mjs v0.2.0
```

已经上传过的文件会跳过。
