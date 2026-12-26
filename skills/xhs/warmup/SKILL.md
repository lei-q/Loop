---
name: 养号
description: 按话题或首页推荐浏览小红书笔记，默认只看。
runs: xhs.warmup
id: xhs.warmup
app: com.xingin.xhs
app_versions: ">=8.0"
version: 4
budget: { steps: 400, vision_calls: 4, max_minutes: 15 }
params:
  - { name: topics, title: 搜什么话题（可以写几个，顿号隔开）, type: list, required: false, example: "美食、旅行" }
  - { name: like, title: 允许偶尔直接点赞笔记, type: bool, required: false, default: "否" }
  - { name: follow, title: 允许偶尔关注作者（仍受账号信任限制）, type: bool, required: false, default: "否" }
commits:
  like: { button: { label_regex: '^(点赞|赞)(按钮)?([ ,，、:：。]|$)' } }
  follow: { button: { label_regex: '^([+＋]|立即)?关注(按钮)?([ ,，、:：。]|$)' } }
human_only:
  - { text_any: ["账号异常", "账号已被封禁", "违反社区规范", "操作太频繁", "操作频繁"], kind: verify }
can: [从首页或搜索结果了解同类内容，按单独授权点赞或关注]
cannot: [发评论、私信或在直播间互动]
---

用户明确要养号时使用。普通搜索、找某篇笔记或调研竞品时按具体目标另行交办。一次性委托用 run_skill，定时用 assign，技能标识为 xhs.warmup。保留用户给的 topics，点赞 like 和关注 follow 分别授权，默认都关闭。

未指定 topics 或话题为空时，直接浏览首页推荐，按当前推荐自然选取普通笔记。无需判断与指定话题的相关性，不搜索，不因缺少话题要求补充或报错。指定话题时，在推荐和搜索结果中按话题选择相关笔记。两种模式都要跳过广告、直播和看过的内容。读到足以判断主题和读者反馈时再换一篇。按任务范围结束，最多浏览 30 篇，最长 15 分钟。仅在明确允许且对象清楚、内容相关时考虑互动，已经点过的跳过。汇报实际看到的主题和代表性内容，区分浏览与互动。
