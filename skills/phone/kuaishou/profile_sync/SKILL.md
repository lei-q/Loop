---
name: 同步快手账号资料
description: 从快手本人主页读取昵称、简介和头像，刷新绑定账号的资料。
runs: kuaishou.profile_sync
id: kuaishou.profile_sync
app: com.smile.gifmaker
version: 1
budget: { steps: 30, vision_calls: 2 }
can: [读取当前登录账号的公开资料]
cannot: [编辑资料、切换账号或进行互动]
---

用昵称和快手号核对本人主页。简介取个人介绍，头像取账号头部的个人头像。排除直播封面、作品描述、店铺信息和推荐账号。
