# SMA · weibo · com.sina.weibo

按应用检索 `platform=app:com.sina.weibo`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| 微博限时浏览 | `weibo/weibo_nurturing` | run_seconds |  |  |  |
| 微博采集作品指标 | `weibo/collect/weibo_metrics_tsdb_scraper` |  | analyze_n_posts |  |  |
| 微博楼中楼评论 | `weibo/weibo_nested_comment` | target_url_list、comment_match_keywords、comment_list |  | 评论 | 最多回复一次。 |
| 微博发布图文 | `weibo/weibo_post_publisher` | body、files | title | 发布 | image |
| 微博发布文字 | `weibo/weibo_text_publisher` | body | title | 发布 | text |
| 微博作品评论 | `weibo/weibo_video_comment` | target_url_list、comment_list |  | 点赞、评论 |  |
| 微博发布视频 | `weibo/weibo_video_publisher` | body、files | title | 发布 | video |
