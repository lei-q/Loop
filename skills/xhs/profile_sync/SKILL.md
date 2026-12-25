---
name: 同步小红书账号资料
description: 从小红书本人主页同步账号名、简介和头像。
runs: xhs.profile_sync
id: xhs.profile_sync
app: com.xingin.xhs
app_versions: ">=8.0"
version: 1
budget: { steps: 30, vision_calls: 2 }
can: [读取当前登录账号的公开资料]
cannot: [编辑资料、切换账号或进行互动]
---

需要刷新绑定账号的资料时用 run_skill，技能标识为 xhs.profile_sync。核实当前是本人资料页，排除其他作者、评论者、推荐账号。确有账号冲突时请本人核对。

以界面直接显示的账号名或小红书号、个人简介为准，头像取同一页中本人的头像控件。不要把编辑提示、标签、粉丝数或笔记封面当成资料。无法核对的值留空。
