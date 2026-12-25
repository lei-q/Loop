---
name: 同步B站账号资料
description: 从B站本人主页读取昵称、简介和头像，刷新绑定账号的资料。
runs: bilibili.profile_sync
id: bilibili.profile_sync
app: tv.danmaku.bili
version: 1
budget: { steps: 30, vision_calls: 2 }
can: [读取当前登录账号的公开资料]
cannot: [编辑资料、切换账号或进行互动]
---

需要刷新绑定的B站账号资料时用 run_skill，技能标识为 bilibili.profile_sync。定时同步用 assign。遇到登录失效、验证或账号不符时，请本人处理。

用昵称和 UID 核对本人空间。简介取个人签名，头像取空间头部的个人头像。区分等级、勋章、会员状态与签名，跳过视频封面和推荐 UP 主。

根据当前界面选择只读操作。以同一页可核实的本人资料为准，缺失项留空，跳过引导填写的占位文案。
