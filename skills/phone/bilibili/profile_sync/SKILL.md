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

用昵称和 UID 核对本人空间。简介取个人签名，头像取空间头部的个人头像。区分等级、勋章、会员状态与签名，跳过视频封面和推荐 UP 主。
