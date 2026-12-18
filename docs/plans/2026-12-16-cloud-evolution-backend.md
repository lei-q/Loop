# 云端大回流与持续进化服务设计计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 接收每个客户端经过同意、去标识和签名的成功/失败进化包，跨客户端聚合研究，验证候选经验，并以可签名、可灰度、可回滚的反馈包反哺客户端与本工程。

**Architecture:** 云端分为 Ingest、Privacy Gate、Aggregation、Research、Validation、Feedback Builder 六个逻辑阶段，所有阶段通过版本化对象和幂等 ID 连接。客户端上传的包不是训练数据直通车：先做 schema/签名/PII/速率检查，再结构化聚合；研究模型只读脱敏样本，不能写代码、改规则或发布；E1/E2 结果进入候选反馈包，E3/E4 结果生成提案或 PR，必须经过离线回放、安全回归、人工审核和发布签名。

**Tech Stack:** HTTPS JSON API、对象存储、关系型聚合表、队列/定时作业、PII 检测、Ed25519 签名、离线回放与 CI；具体云厂商和服务端仓库由部署方另行确定。

---

## 数据分层

1. **原始接收层**：短期 quarantine，只保存经过客户端声明的反馈包和审计元数据；默认不接受截图、控件树、账号资料或诊断原件。
2. **结构化样本层**：拆出 `packageId`、匿名安装 ID、版本桶、app hash、失败标签、固定原语、知识版本、样本时间窗和结果指标；去掉任务原文、对象值、账号 ID、设备序列号。
3. **聚合层**：保存按客户端/版本/app/引擎/知识版本分桶的统计与失败簇；使用差分阈值，低于最小样本不展示或不用于反馈。
4. **研究层**：只读取通过隐私门的结构化样本和有限脱敏案例；模型输出必须是结构化研究报告，并保留输入样本 ID、规则版本、模型版本和置信度。
5. **反馈层**：只发布参数化知识、候选 playbook、负向标注、离线 fixture、回归结果和提案；所有 bundle 有兼容范围、过期时间、回滚 ID、签名 key ID。

## Ingest API

### `POST /v1/evolution/ingest`

请求体为客户端 `CloudEvolutionPackage`，请求头带：

- `Content-Type: application/json`
- `X-Client-Key-Id`：客户端安装级上传密钥引用，不是账号标识；
- `X-Package-Id`：与 body 一致，用于幂等；
- `X-Content-Digest`：规范 JSON 的 SHA-256；
- `X-Signature`：对规范 JSON 的 Ed25519 签名；
- `X-Protocol-Version`：协议版本。

响应：

```json
{"status":"accepted","feedbackId":"fb-..."}
{"status":"duplicate","feedbackId":"fb-..."}
{"status":"retryable","retryAfterSeconds":300,"reason":"暂时不可用"}
{"status":"rejected","code":"pii_residual","reason":"包中存在未清除的个人信息"}
```

服务端必须先做：请求大小、内容类型、schema、签名、digest、时间窗、客户端速率、每日配额、字段 allowlist、匿名安装 ID 格式和幂等键校验。未知字段默认拒收而不是静默接受，协议升级时通过 schema version 明确迁移。

## Privacy Gate

- 再次扫描手机号、身份证、邮箱、订单号、地址、账号名和配置中的姓名词表；命中即拒收并隔离，不尝试“尽量修正后使用”。
- 拒绝 `pngB64`、XML 原文、blob 引用、API key、cookie、设备序列号、账号 ID、任务全文和输入原文。
- `app` 只接受经过约定算法生成的包名哈希或维护方允许的公共 app 标识；客户端 installation ID 不可反解到用户。
- 样本按 `sampleId` 幂等；同一安装的异常高频样本降权或限流，不能通过刷包改变全局结论。
- 记录隐私门版本、拒收原因和审计 ID；拒收包按短期保留策略自动清理。

## 聚合指标

按下列维度分桶：

```text
appHash / appVersion / engineVersion / knowledgeVersion /
failureTag / rootOperation / feedbackPolicy / timeWindow
```

每个桶至少输出：运行数、成功/失败/partial/aborted、排除的人工取消、模型调用/超时/费用、动作失败、守卫拦截、人工协助、自愈率、客户端安装数、版本分布和置信区间。默认要求至少两个匿名安装才生成跨客户端结论；涉及安全、守卫漏拦或诊断样本时使用更高阈值和人工复核。

成功经验不得只按成功率排序。候选经验必须同时满足：

- 来源运行通过双重裁判或维护方审核；
- 至少两个匿名客户端或一个维护方固定 fixture 复现；
- 动作序列已参数化，未包含对象值和账号内容；
- 离线回放结果与预期一致；
- 安全守卫回归为零漏拦；
- 新 app/engine 版本兼容性已验证。

## 失败研究

研究队列优先级：`guard_leak` 与安全异常 > 高频 `execution_fault` / `perception` > 跨 app 重复的 `page_gap` / `app_gap` > 单一环境问题。

每个研究任务输出：

- `clusterId`、样本范围和版本范围；
- 规则初判与模型研究结论；
- 根因层级：任务、app、页面、感知、执行、裁判、环境、守卫或能力；
- 最小复现 fixture（不含原始个人数据）；
- 建议类型：知识候选、负向标注、感知适配提案、执行鲁棒性提案、测试补充或 E3/E4 提案；
- 预期收益、风险、触发条件、验证标准和置信度。

研究模型不能直接生成可执行 guard、原语或代码变更；输出先进入 review queue。

## 反馈包与本工程反哺

### E1/E2：候选反馈包

`BuiltinBundle` 包含：

- `bundleId`、签发时间、过期时间、兼容范围、撤回列表；
- 参数化页面图边、playbook、负向标注和说明；
- 离线 fixture、期望结果、回放版本；
- 来源 cluster、验证客户端数、回归报告；
- rollback ID、签名 key ID、Ed25519 签名。

客户端接收后只进入 candidate store，完成 schema/签名/兼容性/原语白名单检查，再进行离线回放和只读复验，最后按灰度策略晋升；任何失败都能按 rollback ID 精确撤销。

### E3/E4：工程提案或 PR

涉及循环策略、上下文组装、异常处理、guard 放宽、模型训练或协议变化时，云端只生成：

- 结构化提案；
- 脱敏样本和最小 fixture；
- 预期收益与风险；
- 修改建议和待验证条件；
- 关联 CI 任务或 PR 草稿。

必须经过维护方审核、代码审查、全量测试、离线/真机评测和发布流程后才进入主工程。云端服务不具备直接 push、merge、发布或修改客户端规则的权限。

## 可靠性与治理

- 所有 API 和作业按 package/cluster/bundle ID 幂等；重复投递不产生重复样本或重复反馈。
- 接收、研究、反馈构建分别有队列和死信；单个坏包、坏模型或坏反馈不阻塞全局。
- 默认限流、配额、重试和 quarantine；上传失败不影响客户端运行。
- 反馈包支持撤回、过期、灰度停止和密钥轮换；客户端拒收未知 key。
- 提供删除/撤回入口：按匿名安装 ID 删除尚未聚合的可定位样本；已聚合指标只保留不可逆统计，并记录删除影响。
- 记录数据保留期限，原始接收包短期留存，结构化统计按业务与隐私政策留存；绝不以“持续进化”为由无限保存。

## 最小验收矩阵

| 场景 | 预期 |
| --- | --- |
| 合法 aggregate 包 | 接收、幂等入库、进入聚合 |
| 合法 samples 包 | 通过二次隐私门，有限样本进入研究队列 |
| PII/截图/XML/API key | 拒收并隔离，不进入聚合 |
| 重复 package/sample | 返回 duplicate，不重复计数 |
| 单客户端刷包 | 限流/降权，不改变全局结论 |
| 多客户端成功经验 | 达到阈值后生成 candidate bundle |
| 重复失败簇 | 生成研究任务和 proposal，不直接改代码 |
| 错误签名反馈包 | 客户端拒收，不改变本地知识 |
| 回归失败反馈包 | 保持 candidate，不晋升 trusted |
| 紧急安全问题 | 进入高优先级告警与人工处理，不自动放宽规则 |

---

## 端侧 P0 实现记录（2026-12-17，12-15 计划 Task 8–9）

按 [云端大回流设计评审](2026-12-16-cloud-evolution-review.md) 的 P0 分期：只实现云端契约、合成 fixture、签名 outbox 与反馈包接收，**不接真实客户端、不接真实云端 endpoint、不做原图/完整轨迹上传或训练流水线**（这些属于 P1/P2 门禁）。

| 项 | 落点 |
|---|---|
| 版本化云端协议 | `engine/src/feedback/cloud-contract.ts`：`CloudEvolutionPackage`（schemaVersion 1、匿名安装 ID、同意模式 off/aggregate/samples、时间窗、scope/app 哈希、stats/failureClusters/successExperiences、可选 cases、sha256 + ed25519 完整性）；`buildCloudPackage` 统一做 app 哈希、动作参数参数化、证据剥离、作用域匿名、sampleId HMAC 去重；`validateCloudPackage` 做 schema/大小/allowlist/禁止字段/安装 ID/同意/时钟/PII/哈希/参数化/摘要/签名校验 |
| 签名 outbox | `engine/src/feedback/cloud-outbox.ts`：`CloudOutbox` 入队前校验、同 packageId 幂等、pending 总量与每日上传上限；只调用注入的 `CloudUploader`；accepted/duplicate → sent、retryable → pending 指数退避、rejected → quarantine 保留原因；篡改 pending 包直接隔离 |
| 合成 fixture | `engine/src/feedback/fixtures/cloud-accepted.json`、`cloud-rejected-pii.json`、`cloud-duplicate.json` 与 `test-keys.json`（仅测试公钥，私钥已丢弃）；由 `cloud-contract.test.ts` 消费：accepted/duplicate 通过、rejected-pii 以 `pii_residual` 拒绝 |
| 客户端契约验证 | 测试覆盖错误签名、未知 key、篡改、时钟异常、过期、未知字段、aggregate 带案例、原始 app 泄漏、未参数化参数、PII 残留；`cloud-outbox.test.ts` 覆盖 accepted/duplicate/retryable/rejected/未知响应/篡改/限额 |
| 文档 | `engine/doc/引擎接口契约.md` §4.4 增补云端契约；`engine/src/feedback/CONTEXT.md` 增补「云端包 / 云端 outbox」术语 |

## 本地服务与真机 HTTP 联调（2026-12-17）

后续新增 [cloud/](../../cloud/README.md) 单进程服务，完成合成包二次校验、安装级签名、配额、累计快照聚合、规则研究、导航候选签发、回执幂等。上面的 API 为生产设计；本地请求签名与验收步骤以联调说明为准。两轮 Android 15 真机 HTTP + 宿主 CLI 均通过；数据为合成样本，不是生产上报，未上线公网服务。
