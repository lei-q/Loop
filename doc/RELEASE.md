# 发版与自动更新

## 怎么发一个新版本

```bash
git tag -a v0.2.0 -m "修复手机画面黑屏；新增空间与可用技能"
git push origin v0.2.0
```

tag 说明会成为用户更新弹窗里的「更新内容」。推送后：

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

## 手动补发到 Gitee

流水线失败或想重新搬运时，在本机：

```bash
LOOP_GITEE_TOKEN=你的令牌 node scripts/gitee-release.mjs v0.2.0
```

已经上传过的文件会跳过。
