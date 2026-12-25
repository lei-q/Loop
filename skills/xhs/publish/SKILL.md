---
name: 发布
description: 核对小红书笔记的素材、文案、可见范围和发布回执。
id: xhs.publish
app: com.xingin.xhs
app_versions: ">=8.0"
version: 2
budget: { steps: 120, vision_calls: 6 }
commits:
  publish: { button: { text: 发笔记 } }
human_only:
  - { text_any: ["账号异常", "账号已被封禁", "违反社区规范", "实名认证"], kind: verify }
can: [发布已确认且已备好素材的小红书笔记]
cannot: [自行改稿、补选其他素材或重复提交]
---

明确区分拟稿、排期和现在发布。仅拟稿时用 publish_post 保存草稿。发布须有对应账号已确认的文案和素材，遵守用户指定的时间与可见范围。排程由内容审核入口创建，不能用空参数 run_skill 代替授权。

执行已确认的排程时只用本次 post 的专属相册 LoopPost-<id>，核对数量、顺序、类型和预览。标题与正文逐字沿用已确认内容。确认账号、公开可见范围、文案和素材均吻合后才可请求专用发布动作。若疑似已发或结果不明，先查发布记录，避免重复提交。以明确的成功提示或作品记录为准。
