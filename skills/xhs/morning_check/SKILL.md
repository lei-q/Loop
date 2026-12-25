---
name: 晨检
description: 检查小红书登录状态和本人主页，记录粉丝等关键数字。
runs: xhs.morning_check
id: xhs.morning_check
app: com.xingin.xhs
app_versions: ">=8.0"
version: 2
budget: { steps: 40, vision_calls: 3 }
human_only:
  - { text_any: ["账号异常", "账号已被封禁", "违反社区规范"], kind: verify }
can: [核实登录、关注、粉丝、获赞与收藏数]
cannot: [修改资料、发布或互动]
---

一次检查用 run_skill，定期检查用 assign，技能标识为 xhs.morning_check。以目标账号正常登录、本人主页可读为完成条件。

根据当前界面辨认本人主页。核对身份和粉丝数，能看到时同时记录账号、关注数、获赞与收藏总数。区分粉丝与关注，数字和标签要对应。遇到登录失效、验证、封禁或账号不符时说明页面提示，请本人处理。
