# 回流

在端侧与维护方之间传递数据，并保证离开端侧的数据都经过去标识。

## Language

**提案包**：
一份上传给维护方的提案，包含参数化后的技能、离线测试用例、运行统计与去标识的页面指纹序列。
_Avoid_: 上报包

**诊断包**：
用户主动反馈并预览确认后才上传的、已脱敏的问题复现材料。
_Avoid_: 日志包、崩溃报告

**去标识**：
去掉账号、对象值、个人文本等能指向具体人的信息；无法去除时拒绝上传。
_Avoid_: 匿名化、脱敏（脱敏专指出站到搜索或 MCP 的文本处理）

**内置下发**：
维护方审核后下发到端侧的知识与技能；到达端侧后从候选开始。
_Avoid_: 推送、更新包

**数据外流**：
离开端侧的全部数据，包括发给用户所选模型服务商的画面与发给维护方的回流数据。

**上报包**：
`telemetry.ts` 的 `TelemetryPackage`：一次进化周期的脱敏外发包——聚合统计、失败簇与去标识后的用例事件（截图/控件树引用剥掉，账号 ID 哈希、设备序列号置空），包 ID 只用哈希。

**outbox**：
`FileOutboxReporter`：未开启外发返回 `disabled`；开启后先写 `pending/`，有上传适配器才上传，成功移到 `sent/`，被拒移到 `quarantine/`，失败保留 pending 并记重试次数与错误。宿主接缝为 `feedback.evolution` 请求，宿主只把包写入引擎私有 `outbox/pending/`，不写 SQLite、不发网络。

**云端包**：
`cloud-contract.ts` 的 `CloudEvolutionPackage`：跨客户端大回流的版本化出站包（`schemaVersion: 1`）。只含聚合统计、失败簇、成功经验摘要和（仅 `samples` 档）有限案例；匿名安装 ID 是随机安装 ID 的不可逆哈希，app 包名一律换成 `app-` 哈希，动作参数与对象值参数化为 `{{参数}}`，截图/控件树/模型输入引用键直接去掉，带 sha256 摘要与 ed25519 签名。`aggregate` 档不带案例；`off` 不生成包。

**云端 outbox**：
`cloud-outbox.ts` 的 `CloudOutbox`：入队前过出站规则（schema/allowlist/PII/大小/时钟/摘要/签名），同一 `packageId` 幂等；只调用注入的 `CloudUploader`，引擎不发 HTTP。`accepted`/`duplicate` 移 `sent/`，`retryable` 留 `pending/` 指数退避，`rejected` 移 `quarantine/` 并留原因；被篡改的 pending 包直接隔离、不交给 uploader；受 pending 总量、单包大小与每日上传上限约束。

**反馈包**：
`builtin-bundle.ts` 的 `BuiltinBundle`：维护方签名的下发包（`schemaVersion: 1`），带签发/过期时间、兼容范围、`candidates`（知识/技能候选）、待审 `proposals` 与 `fixtures`。客户端先验签、校验兼容范围，再做静态安全检查（未知原语、R2+ 动作、守卫/规则字段、非待审提案一律拒绝），合法内容只写入候选表，不覆盖可信知识；离线回放与只读复验通过后才可晋升；`rollbackId` 可精确撤销该包贡献的节点、边、playbook、负向标注与注释。

**候选**：
`KnowledgeStore` 的 `BuiltinCandidateRecord`：反馈包带来的知识/技能先隔离在 `builtin.json` 的候选表里（状态 `candidate` → `promoted` / `rolled_back`），与页面图、可信 playbook 分开；晋升时记下来源 `bundleId` / `rollbackId` 与贡献清单，供精确回滚。
