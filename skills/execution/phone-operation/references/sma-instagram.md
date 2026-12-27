# SMA · instagram · com.instagram.android

按应用检索 `platform=app:com.instagram.android`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| Instagram采集作品指标 | `ins/collect/ins_metrics_tsdb_scraper` |  | analyze_n_posts |  |  |
| Instagram互动养号 | `ins/ins_nurturing` | run_seconds | like_action_prob、search_action_prob、search_keywords | 点赞 |  |
| Instagram发布图文 | `ins/ins_post_publisher` | body、files | title | 发布 | image |
| Instagram作品评论 | `ins/ins_post_reel_comment` | target_url_list、comment_list |  | 点赞、评论 |  |
| Instagram发布视频 | `ins/ins_reel_publisher` | body、files | title | 发布 | video |
