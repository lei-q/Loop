# SMA · coolapk · com.coolapk.market

按应用检索 `platform=app:com.coolapk.market`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| 酷安采集作品指标 | `coolapk/collect/coolapk_metrics_tsdb_scraper` |  | analyze_n_posts |  |  |
| 酷安采集热榜线索 | `coolapk/coolapk_hot_rank_leads` |  |  |  |  |
| 酷安发布酷图 | `coolapk/coolapk_image_publisher` | body、files | title | 发布 | image |
| 酷安楼中楼评论 | `coolapk/coolapk_nested_comment` | target_url_list、comment_match_keywords、comment_list |  | 评论 | 最多回复一次。 |
| 酷安互动养号 | `coolapk/coolapk_nurturing` | run_seconds | collect_action_prob、like_action_prob、search_action_prob、search_keywords | 点赞、收藏 |  |
| 酷安发布图文 | `coolapk/coolapk_post_publisher` | body、files | title | 发布 | image |
| 酷安作品评论 | `coolapk/coolapk_video_comment` | target_url_list、comment_list |  | 点赞、收藏、评论 |  |
