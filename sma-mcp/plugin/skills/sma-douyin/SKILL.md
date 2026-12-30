---
name: sma-douyin
description: 抖音限时浏览、关键词养号、点赞养号、评论与发布前的授权和素材核对。
---

检索 platform=douyin。限时浏览仅传 run_seconds，范围 10 至 1800 秒，不附加互动。三个养号入口复用 douyin/douyin_nurturing.py，从抖音推荐页开始。

按词浏览选 douyin/douyin_keyword_nurturing，传 run_seconds 和 search_keywords（每行一词）。search_action_prob 是每轮尝试搜索的百分比，有词默认 50，无词不搜索。只在明确授权点赞时选 douyin/douyin_like_nurturing，可以同时传关键词，like_action_prob 默认 10。两个入口的时长范围均为 10 至 1800 秒。禁止传 collect_action_prob，该字段实际控制关注。

推荐和搜索结果都可能触发双击。限定只赞相关内容、最低赞数或精确次数时，说明缺口并保留用户限制，禁止改成概率点赞。回执区分实际提交搜索、浏览轮数和双击次数，不能据此推断匹配内容或平台点赞成功。

评论脚本 douyin/douyin_comment 同时包含点赞和评论。用户必须明确同意两项动作，并提供一个作品链接和一条评论原文。params.target_url_list 和 params.comment_list 逐字取自用户消息。缺项、否定点赞或要求批量时停止登记该脚本。

发布前按素材类型检索并查看 media 和 needs。核实账号、标题、正文、附件顺序后登记确认。回执记录了发送操作时，只说明实际记录的操作，平台公开展示状态需另行核实。
