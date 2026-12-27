# SMA · facebook · com.facebook.katana

按应用检索 `platform=app:com.facebook.katana`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| Facebook互动养号 | `fb/base/fb_ces_nurturing` | run_seconds | collect_hot_post、like_action_prob、score_threshold、search_action_prob、search_keywords | 点赞 |  |
| Facebook点赞并评论 | `fb/base/fb_comment` | target_url_list、comment_list |  | 点赞、评论 |  |
| Facebook发布图文 | `fb/base/fb_post_publisher` | body、files | title | 发布 | image |
| Facebook采集评论用户 | `fb/collect/fb_commit_user_collect` | target_url_list |  |  |  |
| Facebook采集作品指标 | `fb/collect/fb_metrics_tsdb_scraper` |  | analyze_n_posts、max_scrolls |  |  |
| Facebook采集公共主页 | `fb/collect/fb_page_search_collect` | search_keywords | max_empty_scrolls、max_pages、max_scrolls |  |  |
| Facebook采集主页帖子 | `fb/collect/fb_profile_posts_collect` | profile_links | max_scrolls、score_threshold |  |  |
| Facebook采集短视频 | `fb/collect/fb_reels_search_collect` | search_keywords | date_posted、max_scrolls、sort_by |  |  |
| Facebook批量私信 | `fb/msg/fb_bulk_dm` | message_list、user_name_list |  | 发送 |  |
| Facebook挖掘线索 | `fb/msg/fb_lead_mining` | target_url_list | comment_goal、lead_topic、persona | 点赞、评论 |  |
