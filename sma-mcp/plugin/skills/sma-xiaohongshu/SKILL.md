---
name: sma-xiaohongshu
description: 小红书图文、视频、文字卡片、浏览和运营数据的参数与排期。
---

检索 platform=xhs。仅发布正文时核实用户是否接受「写文字」生成卡片。图文与视频按用户附件类型选 media=image 或 video。run_sma 的 params 传 title、body、files（按顺序的附件名数组）。文本发布省略 files。后台相册由 Loop 创建，禁止填本地路径或自行选择相册。

只浏览首页时用 browse，run_seconds 必须是 10 至 1800 的整数，例如一分钟传 60。缺少时长先问。首页、关键词和点赞三个入口复用同一底层脚本。关键词浏览核对 search_keywords、run_seconds 和 search_action_prob。设为 100 仍会穿插刷列表。only_follow_page 开启后不会执行关键词搜索，关注页不代表关注作者。只浏览时互动概率全部设 0。明确允许点赞时选 xhs/base/xhs_like_nurturing，可同时传关键词，默认点赞概率 15%。不启用收藏或关注。score_threshold 是 CES 评分阈值。用户限定相关性、最低赞数或精确次数时，说明缺口，不得替换为随机点赞。用户要求关注、指定顺序或精确次数时重新核对动作实现和回执证据。

重复纯浏览通过 xhs.warmup 的计划卡核对每次秒数与节奏。草稿或排期用 publish_post 保存后由用户审核。运营数据用 xhs.read_stats，notes 在 1 到 50 之间；回执只反映本次成功采集的指标。

采集搜索联想词时选择 xhs/collect/xhs_search_suggest_collect，search_keywords 按行填写，max_suggestions 为每个词保留 1–50 条。按搜索词分别汇报实际采集的建议。

用户已经进入目标笔记或评论区时，采集或分析评论优先使用 xhs/base/xhs_public_opinion，传 resume_current=true。核验前台详情页后，在本笔记内寻找评论开头，逐屏记录主评和回复，尝试展开回复与折叠评论。用户要求不回顶、只读主评或限制屏数时，改用 phone_task 保留这些限制。页面核验失败时停止，不重新搜索。核对开头、到底、已读条数、页面总数及未展开项。分析失败时用已存原文，不用为生成摘要重复采集。
