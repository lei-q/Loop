---
name: sma-douyin
description: 抖音限时浏览、评论与发布前的授权和素材核对。
---

检索 platform=douyin。限时浏览仅传 run_seconds，范围 10 至 1800 秒，不附加互动。评论脚本 douyin/douyin_comment 同时包含点赞和评论。用户必须明确同意两项动作，并提供一个作品链接和一条评论原文。params.target_url_list 和 params.comment_list 逐字取自用户消息。缺项、否定点赞或要求批量时停止登记该脚本。

发布前按素材类型检索并查看 media 和 needs。核实账号、标题、正文、附件顺序后登记确认。回执记录了发送操作时，只说明实际记录的操作，平台公开展示状态需另行核实。
