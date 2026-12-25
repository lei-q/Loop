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

需要刷新绑定的快手账号资料时用 run_skill，技能标识为 kuaishou.profile_sync。定时同步用 assign。遇到登录失效、验证或账号不符时，请本人处理。

用昵称和快手号核对本人主页。简介取个人介绍，头像取账号头部的个人头像。排除直播封面、作品描述、店铺信息和推荐账号。

根据当前界面选择只读操作。以同一页可核实的本人资料为准，缺失项留空，跳过引导填写的占位文案。
