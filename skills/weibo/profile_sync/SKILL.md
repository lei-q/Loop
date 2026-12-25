---
name: 同步微博账号资料
description: 从微博本人主页读取昵称、简介和头像，刷新绑定账号的资料。
runs: weibo.profile_sync
id: weibo.profile_sync
app: com.sina.weibo
version: 1
budget: { steps: 30, vision_calls: 2 }
can: [读取当前登录账号的公开资料]
cannot: [编辑资料、切换账号或进行互动]
---

需要刷新绑定的微博账号资料时用 run_skill，技能标识为 weibo.profile_sync。定时同步用 assign。遇到登录失效、验证或账号不符时，请本人处理。

用昵称和本人主页标识核对账号。简介取个人简介，头像取主页头部的个人头像。区分认证说明、会员标志与个人简介，跳过置顶微博和转发来源。

根据当前界面选择只读操作。以同一页可核实的本人资料为准，缺失项留空，跳过引导填写的占位文案。
