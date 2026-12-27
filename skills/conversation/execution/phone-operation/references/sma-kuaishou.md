# SMA · kuaishou · com.kuaishou.nebula

按应用检索 `platform=app:com.kuaishou.nebula`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。

| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |
|---|---|---|---|---|---|
| 快手限时浏览 | `ks/ks_nurturing` | run_seconds |  |  |  |
| 快手极速版发布图文 | `ks/ks_image_publisher` | body、files、title |  | 发布 | image |
| 快手极速版发布视频 | `ks/ks_video_publisher` | body、files | title | 发布 | video |
