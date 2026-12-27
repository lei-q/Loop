# SMA · tiktok · com.zhiliaoapp.musically

按应用检索 `platform=app:com.zhiliaoapp.musically`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| TikTok账号健康检查 | `tiktok/base/tiktok_account_health_check` |  | analysis_wait、max_scrolls、no_issue_keyword |  |  |
| TikTok查找指定作品 | `tiktok/base/tiktok_article_search` |  | content_match_keyword、search_keywords、target_url_list |  | 只读。按可用字段给出作品链接、搜索词或作者 ID 和作品标题。 |
| TikTok互动养号 | `tiktok/base/tiktok_ces_nurturing` | run_seconds | collect_action_prob、collect_hot_post、follow_action_prob、like_action_prob、score_threshold、search_action_prob、search_keywords | 点赞、收藏、关注 |  |
| TikTok冷启动养号 | `tiktok/base/tiktok_cold_start` | duration | collect_action_prob、like_action_prob | 点赞、收藏 |  |
| TikTok采集意向评论 | `tiktok/base/tiktok_intent_comment_leads` | target_url_list | collect_action_prob、collect_hot_post、comment_match_keywords、enable_commit_filter、follow_action_prob、like_action_prob、run_seconds、score_threshold、search_action_prob、search_keywords |  |  |
| TikTok楼中楼评论 | `tiktok/base/tiktok_nested_comment` | target_url_list、comment_match_keywords、comment_list |  | 评论 | 最多回复一次。 |
| TikTok发布视频 | `tiktok/base/tiktok_post_publisher` | body、files | title | 发布 | video |
| TikTok编辑个人资料 | `tiktok/base/tiktok_profile_editor` |  | bio、text | 修改资料 | 提供昵称或简介，头像不在本次范围内。 |
| TikTok作品评论 | `tiktok/base/tiktok_video_comment` | target_url_list、comment_list |  | 点赞、收藏、评论 |  |
| TikTok采集作品指标 | `tiktok/collect/tiktok_metrics_tsdb_scraper` |  | analyze_n_posts |  |  |
| TikTok关闭应用 | `tiktok/live/close_app` |  | anchor_id、anchor_name、project_id、target_url | 关闭应用 |  |
| TikTok进入直播间 | `tiktok/live/tiktok_join_live` | target_url | anchor_id、anchor_name、entry_mode、event_mode、project_id |  |  |
| TikTok直播评论 | `tiktok/live/tiktok_live_comment` | target_url、dispatch_content | anchor_id、anchor_name、dispatch_interval、entry_mode、event_mode、project_id | 评论 |  |
| TikTok采集直播评论 | `tiktok/live/tiktok_live_comment_leads` | target_url | anchor_id、anchor_name、entry_mode、event_mode、project_id、scan_interval |  |  |
| TikTok直播点赞 | `tiktok/live/tiktok_live_like` | target_url、like_count | anchor_id、anchor_name、entry_mode、event_mode、project_id | 点赞 | 明确点赞次数，至少一次。 |
| TikTok直播养号 | `tiktok/live/tiktok_live_nurturing` | search_keywords、run_seconds | max_browse_rooms、max_stay_seconds、min_stay_seconds、rooms_per_search |  |  |
| TikTok采集在线观众 | `tiktok/live/tiktok_live_online_user_leads` | target_url | anchor_id、anchor_name、entry_mode、event_mode、project_id |  |  |
| TikTok监测直播人数 | `tiktok/live/tiktok_realtime_viewer_monitor` | target_url | anchor_id、anchor_name、entry_mode、event_mode、project_id |  |  |
| TikTok批量私信 | `tiktok/msg/tiktok_bulk_dm` | message_list、user_id_list |  | 发送 |  |
| TikTok采集群聊 | `tiktok/msg/tiktok_group_chat_scraper` | group_names | max_scrolls、time_interval_days |  |  |
