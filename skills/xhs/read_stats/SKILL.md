---
name: 读数据
description: 采集小红书本号的粉丝和近期作品互动数据，更新运营快照。
runs: xhs.read_stats
id: xhs.read_stats
app: com.xingin.xhs
app_versions: ">=8.0"
version: 4
budget: { steps: 900, vision_calls: 4 }
params:
  - { name: notes, title: 读最近几条笔记, type: number, required: false, default: "10", example: "10" }
human_only:
  - { text_any: ["账号异常", "账号已被封禁", "违反社区规范"], kind: verify }
can: [采集本号粉丝和最近笔记的赞、评、藏、阅读量]
cannot: [读取其他账号的后台数据或进行互动]
---

用户需要最新数据时用 run_skill，定时采集用 assign，技能标识为 xhs.read_stats。notes 是最近作品数，默认 10。分析已有数据时先查 get_account 的 metrics 视图，注明采集时间。

在本号主页或作品管理页核实账号和粉丝数。根据现场可见信息选择最可靠的来源。区分主页累计获赞与单篇获赞、阅读与曝光。卡片缺少赞、评、藏时可查看详情。以标题和作者辨认重复作品，注意置顶与时间顺序。逐篇记录可见指标，缺失值留空。已达数量或没有更多作品时结束，说明实际覆盖范围。
