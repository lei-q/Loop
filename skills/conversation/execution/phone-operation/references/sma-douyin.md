# SMA · douyin · com.ss.android.ugc.aweme

按应用检索 `platform=app:com.ss.android.ugc.aweme`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| 抖音点赞并评论 | `douyin/douyin_comment` | target_url_list、comment_list |  | 点赞、评论 | 先点赞再评论，需同时授权。提供单条规范抖音链接和不超过 200 字的单行评论。 |
| 抖音限时浏览 | `douyin/douyin_nurturing` | run_seconds |  |  |  |
| 抖音发布图文 | `douyin/douyin_image_publisher` | body、files | title | 发布 | image |
| 抖音楼中楼评论 | `douyin/douyin_nested_comment` | target_url_list、comment_match_keywords、text |  | 评论 | 最多回复一次。 |
| 抖音发布视频 | `douyin/douyin_post_publisher` | body、files | title | 发布 | video |
