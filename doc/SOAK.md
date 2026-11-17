# 7 天无人值守测试（MVP §5 稳定性）

## 目标
| 指标 | 验收线 |
|---|---|
| 技能成功率（等你处理的不算失败） | ≥ 95% |
| 看屏幕占步骤 | < 15% |
| 每号每天模型费 | ≤ ¥0.8 |
| 画面断流后恢复 | ≤ 10 秒（界面自动重连） |
| 模型进程崩溃 | 自动重启（指数退避，最长 2 分钟） |
| WiFi / 云手机 adb 掉线 | 每 5 秒检查并重连 |

## 准备
1. 手机：每部装好 ADBKeyboard、登录小红书、填好人设。
2. `.env`：看屏幕、回复、文案的模型和价格都配好。
3. 数据库：用正式库，或新建一个：
   ```bash
   cargo run -p loopd -- job add <serial> <账号id> xhs.morning_check "at 07:20 jitter 10m" --trust auto --db soak.db
   cargo run -p loopd -- job add <serial> <账号id> xhs.read_stats "at 07:30,19:30 jitter 10m" --trust auto --db soak.db
   cargo run -p loopd -- job add <serial> <账号id> xhs.reply_comments "every 2h jitter 15m" --db soak.db       # 先给我看
   cargo run -p loopd -- job add <serial> <账号id> xhs.warmup "at 14:00 jitter 40m" --db soak.db              # 只浏览
   cargo run -p loopd -- persona <账号id> "名字" "一句话性格" "底线1;底线2" --db soak.db
   ```
   养号关键词：`sqlite3 soak.db "UPDATE job SET params='{\"topics\":[\"…\",\"…\"]}' WHERE skill_id='xhs.warmup'"`

## 运行
```bash
sh scripts/soak.sh soak.db 7
```
- 每 6 小时写一份 `soak/health-*.txt`（成功率、看屏幕占比、每号每天花费、失败原因前三、每天一句话）。
- 编排日志在 `soak/serve-*.log`。
- 期间草稿会累积在确认流里：用 `loopd drafts / send / drop` 或桌面端「今天」处理。
- 「需要你」（验证码、登录）出现时，手机会被冻结直到处理：用桌面端接管，或在手机上处理后 `loopd` 里交还。

## 结束后
```bash
cargo run -p loopd -- health 7 --db soak.db
```
把结果贴进 `doc/W8_REPORT.md`。
