# W1 运行时 + 网关 · 记录

> 日期：2026-11-17。分支 `w0-foundation`。真机：小米 24031PN0DC（Android 15，已登录小红书测试号）。

## 完成了什么
- **技能脚本格式**（`crates/loop-core/src/skill.rs`）：YAML，步骤有 launch / stop / tap / wait / input / swipe / back / home / sleep / read / if / ask / commit / finish / fail。字段写错、提交类型没声明、选择器为空都会在加载时报错。
- **选择器**（`selector.rs`）：按 id / 文字 / 描述 / 类型 / 正则定位，支持 index 和 within；`near` 读「粉丝」旁边的数字；`parse_count` 解析 `9,820`、`1.2万`、`3.4w`、`10万+`。
- **网关**（`gateway.rs`）：
  - 接管时拒绝一切动作。
  - 每次读取都检测验证码 / 付款 / 人脸 / 登录页（常量规则 + 技能追加），命中即冻结手机，直到人工处理。
  - 提交按钮拦截：没有一次性放行令牌时，点到「发送」这类按钮（或按回车）一律拒绝；令牌用一次就作废。
- **执行器**（`runtime/`）：逐步执行并写步骤日志；找不到元素时看屏幕兜底，成功后把新的定位方式记成待审补丁；commit 按「交给它到什么程度」决定生成草稿还是放行；完成标记保证同一条不会处理两次；读数和判断复用最近一次读取，不重复花 2 秒。
- **模型进程**（`agent/`）：Bun + Vercel AI SDK v7，JSON-RPC over stdio；按用途选模型；`locate` 优先返回界面结构里的编号，其次才是坐标，越界或不存在的编号会被丢掉；没配 Key 时返回「找不到」而不是报错；按价格表算每次花费。
- **晨检脚本** `skills/xhs/morning_check.yaml`；`loopd run` / `loopd check`；Tauri 命令 `run_skill`。
- 测试：Rust 41 个（loop-core 29、loop-device 12），agent 7 个，全部通过；workspace 无警告。

## 真机结果
| 场景 | 结果 |
|---|---|
| 晨检（正常脚本） | ✅ 13.7 s，11 步全部「自动」，读到 粉丝 8 / 关注 1 / 获赞与收藏 0 / 小红书号 |
| 晨检（把「我」的选择器故意改坏，用离线 stub 看屏幕） | ✅ 18.3 s，兜底点中「我」，跑完全程；生成待审补丁 `{"old":{"desc":"个人主页"},"new":{"desc":"我"}}`，run 计 1 次看屏幕 |
| 同上，但没有模型 | ✅ 干净失败：`找不到 {"desc":"个人主页"}`，步骤日志写明原因 |

## 发现
1. **小红书的 resource-id 全部被混淆**（`0_resource_name_obfuscated`），只能按文字 / content-desc / 相对位置定位。好在底部导航、主页数字都有稳定的描述（`desc="我"`、`desc="8粉丝"`）。
2. **耗时主要在读取界面**：晨检 13.7 s 里有 4 次读取（每次约 2.2 s）和启动等待。复用读取后已从 28.6 s 降到 13.7 s。
3. serde_norway 把枚举当 YAML 标签（`!launch`），技能改为先转 JSON 再解析，写法保持 `- launch: {}`。

## 没做完 / 需要你
- **真实视觉模型还没联调**：本机没有可用的模型 Key（环境里只有 Claude Code 自己的网关地址，没有可供应用使用的 Key）。兜底链路已用离线 stub 在真机上跑通；拿到 Key 后运行：
  ```bash
  LOOP_KEY_QWEN=sk-... cargo run -p loopd -- run 172.25.58.1:5555 /tmp/morning_broken.yaml --agent "bun agent/src/main.ts"
  ```
  如果用 Claude 看屏幕：`LOOP_MODEL_LOCATE=anthropic:claude-sonnet-5-5 ANTHROPIC_API_KEY=...`。
- **成本还没实测**：要等真实模型跑起来，ledger 表目前只有表结构，W1 的模型进程会在返回里带 tokens 和花费，写 ledger 放到 W2。
- **桌面端还不能看屏幕兜底**：Tauri 命令 `run_skill` 暂时不带模型进程（要先把 agent 编译成单文件并打包），W2 处理。
- rockchip 上中文粘贴失败的问题仍在（W0 发现），`input` 步骤默认会校验输入框文字，至少不会静默出错。
- 风控实测仍需要你配合（见 W0_REPORT）。
