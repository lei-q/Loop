# SMA · threads · com.instagram.barcelona

按应用检索 `platform=app:com.instagram.barcelona`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| Threads采集作品指标 | `threads/collect/threads_metrics_tsdb_scraper` |  | analyze_n_posts |  |  |
| Threads查找指定作品 | `threads/threads_article_search` | target_url_list |  |  | 只读。按可用字段给出作品链接、搜索词或作者 ID 和作品标题。 |
| Threads发布文字 | `threads/threads_publisher` | body | title | 发布 | text |
| Threads智能养号 | `threads/threads_smart_nurturing` | run_seconds | browse_goal、comment_goal、persona、with_screenshot | 评论 |  |
