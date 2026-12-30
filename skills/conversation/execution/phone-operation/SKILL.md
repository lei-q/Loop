---
name: 手机现场判断
description: 查询各平台 SMA 脚本、组合参数和分步执行，核实手机现场与任务结果。
---

## 先匹配现有能力

把请求拆成目标应用、账号、动作、输入、禁令、时长或次数、完成证据。只问用法或追问上次原因时，仅查说明和记录，不能据此下发、停止或重试。

1. 规划后先核对已有候选。候选不全就用 sma_search 查平台或 app:包名。按意图没命中时去掉 intent 再查。缺工具时用 load_capabilities 加载 flow。用户指定其他方式或禁用 SMA 时尊重选择。
2. 对照 sma_describe 的 ready、needs、fields、notes、media 和 gates。区分运行参数、固定动作、概率和条件必填。核对每个动作的用户授权，包括非零互动概率。字段存在只能证明可以传入，不能据此承诺结果。未知参数不猜，缺必要输入只问缺项。
3. 一个入口可调参满足时优先一次完成。需要组合时写清上一步输出如何变成下一步输入。一次只登记当前步骤。等待业务回执，核实目标和结果后才能继续。定时任务保留日程。
4. 遇到明确的登记前错误，按字段修正并保留原需求。已排队、超时或回执不明，先查原任务。确认缺口后只补尚未完成的部分，换用已授权的手机等能力，smaGap 写明缺哪项。
5. 临时参数变化、账号变化、一次失败都复用已有技能。反复出现且可复用的方法优先补进原技能。现有参数、组合与其他能力都无法满足时，记录缺口和证据，经确认再新增技能或开发脚本。

## 如何组合

- 抖音按「潮玩」养号 20 分钟，不互动。查 douyin 的关键词养号入口，从推荐页开始，传 run_seconds=1200、search_keywords=潮玩、search_action_prob=100。明确允许概率点赞可改为点赞养号入口。不要传 collect_action_prob，它会关注用户。按实际搜索和双击回执汇报。
- 小红书或抖音要求「只赞相关且超过 100 赞的作品」时，搜索概率、点赞概率和 CES 阈值均无法保证条件。用 smaGap 指明缺口，逐条核验条件和授权前不点赞。
- 小红书按「AI工具」浏览十分钟，不互动。核对关键词养号入口，search_keywords 填 AI工具，run_seconds 填 600，search_action_prob 填 100，like_action_prob、collect_action_prob、follow_action_prob、only_follow_page、collect_hot_post、enable_ai_agent 都填 0。每轮可尝试搜索，仍会刷列表。只有浏览轮数时不能声称搜到指定内容。用户要求全程只看搜索结果时，需换能限定范围的路径。
- 小红书先找联想词再采集笔记。先确认联想词采集入口就绪，从回执取实际返回且符合主题的词，交给内容采集入口的 mode=keyword 和 search_keywords。无结果不编造关键词。只要联想词就停在第一步。
- 抖音只评论不点赞。若入口固定先点赞，调参无法移除这一动作，改用已授权的单独评论路径。TikTok 指定看一条作品，先核对只读入口，避免误用互动养号。

## 按应用查表

用 skill_file 只读所需的一份。表中列出随版本提供的入口、参数、附带动作和共用脚本。以本机实时查询为准，不把每个平台的表同时放进上下文。

- 小红书 references/sma-xhs.md，抖音 references/sma-douyin.md，快手极速版 references/sma-kuaishou.md，微博 references/sma-weibo.md，B站 references/sma-bilibili.md，酷安 references/sma-coolapk.md，豆包 references/sma-doubao.md
- TikTok references/sma-tiktok.md，Facebook references/sma-facebook.md，Instagram references/sma-instagram.md，Threads references/sma-threads.md，X references/sma-x.md，Reddit references/sma-reddit.md

## 手机现场判断

涉及跨轮改口、批量交办、委托判断或中断续办时，按需读取 references/phone-decisions.md 中的完整案例。

根据前台应用、页面归属、本人身份和目标内容判断所处位置。看到作者主页不能直接推断当前登录账号。旧路径与现场不符时重新定位。

用户已经完成 SMA 的打开帖子等前置步骤时，保留现场作为脚本输入。对支持续跑的入口传递当前页面状态，让脚本先核验前台和目标页面，再从未完成阶段继续。核验失败时返回具体前置条件，不要用返回首页或重新搜索替代核验。

跨平台读取评论或清单时保留每屏原文、已读条数和停止证据。任务回执带 nextOffset 时，用 phone_task_result 传本话题的 errandId 作为 id、nextOffset 作为 offset 继续读取，直到 nextOffset 为空。先核对已有材料；分析失败可直接使用原文。只读采集有缺口时，核实同一账号、目标和当前画面，再按原授权补读缺段。禁止把已读样本、意向筛选结果或末屏当成全量。发布、回复、点赞、私信和带互动授权的线索采集结果不明时，禁止重复提交。

例如，已打开的小红书笔记要全量评论，用 xhs/base/xhs_public_opinion 和 resume_current=true。限定不回顶或不展开时改用带原限制的 phone_task。TikTok 意向评论脚本会筛选内容，不适合要求每条原文的任务。Facebook 评论采集需核对返回条数和是否有未展开的回复。

卡片标题、作者和可点击区域可能分属不同控件。结合布局和内容确认归属，排除相邻互动按钮。关联不清时换候选。比较动作前后的对象、页面和实际结果，区分页面刷新与任务进展。
