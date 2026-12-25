---
name: sma-xiaohongshu
description: 小红书图文、视频、文字卡片、浏览和运营数据的参数与排期。
---

检索 platform=xhs。仅发布正文时核实用户是否接受「写文字」生成卡片。图文与视频按用户附件类型选 media=image 或 video。run_sma 的 params 传 title、body、files（按顺序的附件名数组）。文本发布省略 files。后台相册由 Loop 创建，禁止填本地路径或自行选择相册。

只浏览首页时用 browse，run_seconds 必须是 10 至 1800 的整数，例如一分钟传 60。缺少时长先问。关键词浏览要核对 search_keywords；点赞需要独立授权。用户要求关注、指定顺序或精确次数时重新核对脚本能力。

重复纯浏览通过 xhs.warmup 的计划卡核对每次秒数与节奏。草稿或排期用 publish_post 保存后由用户审核。运营数据用 xhs.read_stats，notes 在 1 到 50 之间；回执只反映本次成功采集的指标。

采集搜索联想词时选择 xhs/collect/xhs_search_suggest_collect，search_keywords 按行填写，max_suggestions 为每个词保留 1–50 条。按搜索词分别汇报实际采集的建议。
