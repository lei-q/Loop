# SMA · xhs · com.xingin.xhs

按应用检索 `platform=app:com.xingin.xhs`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| 小红书限时浏览 | `xhs/base/xhs_ces_nurturing` | run_seconds |  |  |  |
| 小红书查找指定作品 | `xhs/base/xhs_article_search` |  | article_title、author_user_id、event_id、event_name、project_id、project_name、target_url、title_match_threshold |  | 只读。按可用字段给出作品链接、搜索词或作者 ID 和作品标题。 |
| 小红书查验评论 | `xhs/base/xhs_comments_check` | target_url、comment_text | article_title、author_url、comment_match_threshold、max_scrolls、title_match_threshold |  |  |
| 小红书楼中楼评论 | `xhs/base/xhs_nested_comment` | target_url_list、comment_match_keywords、comment_list |  | 评论 | 最多回复一次。 |
| 小红书笔记评论 | `xhs/base/xhs_note_and_video_comment` | target_url_list、comment_list |  | 点赞、收藏、评论 |  |
| 小红书发布图文 | `xhs/base/xhs_note_publisher` | body、files、title |  | 发布 | image 标题最多 20 字，正文最多 1000 字。 |
| 小红书分析舆情 | `xhs/base/xhs_public_opinion` |  | article_title、author_user_id、resume_current、sentiment_requirement、target_url、title_match_threshold |  | 已打开目标笔记时传 resume_current=true。只读核验当前页，在评论区从头逐屏采集主评和回复，尝试展开折叠项，不重新搜索。以回执原文、页头总数、到底证据和缺口为准。分析为空也要使用原文，样本不能当全量。用户限定只看当前屏、只读主评或不许回顶时改用按范围读屏。 |
| 小红书发布视频 | `xhs/base/xhs_video_publisher` | body、files、title |  | 发布 | video 标题最多 20 字，正文最多 1000 字。 |
| 小红书采集作者笔记 | `xhs/collect/xhs_author_notes_collect` | author_id | collect_content、collect_link、max_notes、max_scrolls |  |  |
| 小红书采集笔记 | `xhs/collect/xhs_content_collect` |  | collect_link、days、max_notes、max_scrolls、mode、search_keywords |  | 非 feed 模式必须提供 search_keywords。 |
| 小红书采集创作者热点 | `xhs/collect/xhs_creator_hot_topics` |  | max_scrolls、max_topics |  |  |
| 小红书采集群聊 | `xhs/collect/xhs_group_chat_scraper` | group_names | time_interval_minutes |  |  |
| 小红书采集作品指标 | `xhs/collect/xhs_metrics_tsdb_scraper` |  | analyze_n_posts |  |  |
| 小红书采集搜索联想词 | `xhs/collect/xhs_search_suggest_collect` | search_keywords | collect_screenshot、max_suggestions、wait_seconds |  |  |
| 小红书直播评论 | `xhs/live/xhs_live_commit` | target_url、comment_list | max_interval、min_interval | 评论 |  |
| 小红书智能养号 | `xhs/smart/xhs_smart_nurturing` | run_seconds | browse_goal、comment_goal、max_notes_per_keyword、max_replies_per_note、persona | 评论 |  |
| 小红书作品设为仅自己可见 | `xhs/xhs_permission_setter` | hide_recent_n_posts |  | 修改权限 | 明确要隐藏的作品数量，至少一条。 |
| 小红书编辑个人资料 | `xhs/xhs_profile_editor` |  | introduce、text | 修改资料 | 提供昵称或简介，头像不在本次范围内。 |
| 小红书发布文字 | `xhs/base/xhs_text_publisher` | body | title | 发布 | text 标题最多 20 字，正文最多 1000 字。 复用脚本 xhs/base/xhs_note_publisher |
| 小红书关键词养号 | `xhs/base/xhs_keyword_nurturing` | search_keywords、run_seconds | collect_action_prob、collect_hot_post、enable_ai_agent、follow_action_prob、like_action_prob、only_follow_page、score_threshold、search_action_prob |  | 关键词入口不互动。需点赞时改用点赞养号入口，可同时传关键词。概率无法限定只赞相关内容、最低赞数或精确次数，有限定时用 smaGap 说明缺口，不得改成随机点赞。 未指定时，有关键词的搜索概率为 50%，无关键词为 0。热门采集可能覆盖搜索概率。搜索后仍会浏览列表，概率不保证次数或结果。 点赞须明确授权，收藏和关注概率须设 0。only_follow_page 开启时不执行关键词搜索。score_threshold 是 CES 阈值，不能筛选点赞数。 复用脚本 xhs/base/xhs_ces_nurturing |
| 小红书点赞养号 | `xhs/base/xhs_like_nurturing` | run_seconds | collect_action_prob、collect_hot_post、enable_ai_agent、follow_action_prob、like_action_prob、only_follow_page、score_threshold、search_action_prob、search_keywords | 点赞 | 关键词入口不互动。需点赞时改用点赞养号入口，可同时传关键词。概率无法限定只赞相关内容、最低赞数或精确次数，有限定时用 smaGap 说明缺口，不得改成随机点赞。 未指定时，有关键词的搜索概率为 50%，无关键词为 0。热门采集可能覆盖搜索概率。搜索后仍会浏览列表，概率不保证次数或结果。 点赞须明确授权，收藏和关注概率须设 0。only_follow_page 开启时不执行关键词搜索。score_threshold 是 CES 阈值，不能筛选点赞数。 省略点赞概率时默认 15%。 复用脚本 xhs/base/xhs_ces_nurturing |
