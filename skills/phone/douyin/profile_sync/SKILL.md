---
name: 同步抖音账号资料
description: 从抖音本人主页读取昵称、简介和头像，刷新绑定账号的资料。
runs: douyin.profile_sync
id: douyin.profile_sync
app: com.ss.android.ugc.aweme
version: 1
budget: { steps: 30, vision_calls: 2 }
can: [读取当前登录账号的公开资料]
cannot: [编辑资料、切换账号或进行互动]
---

用昵称和抖音号核对本人主页。简介取个人介绍，头像取账号头部的个人头像。排除直播提示、作品标题、获赞数、粉丝数和推荐用户。
