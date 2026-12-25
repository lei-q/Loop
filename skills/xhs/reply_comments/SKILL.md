---
name: 回评论
description: 处理小红书收到的评论，按账号口吻拟回复并遵守审核设置。
runs: xhs.reply_comments
id: xhs.reply_comments
app: com.xingin.xhs
app_versions: ">=8.0"
version: 5
budget: { steps: 400, vision_calls: 6 }
params:
  - { name: limit, title: 最多处理几条评论, type: number, required: false, default: "20", example: "20" }
commits:
  reply: { button: { text: 发送 } }
human_only:
  - { text_any: ["账号异常", "账号已被封禁", "违反社区规范"], kind: verify }
can: [核对原笔记与留言，逐条处理收到的评论]
cannot: [私信、主动评论别人的笔记或发送图片]
---

核实账号、处理范围和是否只拟稿。一次性处理用 run_skill，定时用 assign，技能标识为 xhs.reply_comments，limit 限制本次处理的条数，默认 20。只讨论回复措辞时直接给草稿。

以本人收到的评论通知为依据。根据当前页面辨认来源、作者、原文和对应笔记，优先处理需要回应的问题。对有完整来源的通知使用专用回复动作，交给账号的回复规则、拟稿和审核机制。审核后续发只找对应的原评论。不要自行输入回复文字或点击发送。没有新评论时以列表状态为证，来源不清时说明缺口。
