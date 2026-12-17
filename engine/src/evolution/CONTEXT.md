# 进化

在运行结束后从轨迹中提炼知识与技能，并积累系统无权自行修改部分的提案。

## Language

**双重裁判**：
先用规则、再用强模型判断一次运行是否真的做对了；两者都通过才允许入库。
_Avoid_: 评审、验证

**裁判分歧**：
规则结论与模型结论不一致；该运行不入库，单独记录待抽样复核。

**抽象入库**：
去掉走弯路的步骤、把对象值参数化后写入知识；是轨迹中的账号信息进入全局作用域前的隔离边界。
_Avoid_: 存档、保存

**复用回写**：
执行模式的运行结束时由执行侧直接触发的一次知识写入：核对它是否照着命中的 playbook 独立走完，把成功或失败记回该流程的成败样本。与抽象入库不同，它跨账号读取轨迹、也不产生新知识，入口仍是知识库的入库；同一次运行只记一次。
_Avoid_: 回灌、反馈、同步结果

**失败归因**：
给一次失败打上唯一的主标签，共九类。
_Avoid_: 错误分类、打标

**空闲复验**：
用户空闲时重新跑一遍候选知识，只走只读路径，停在提交点之前。
_Avoid_: 巡检、回归

**提案**：
系统对自己无权修改的部分（E3、E4、放宽规则）或需要维护方决定的部分（内置技能）提出的修改建议，必须附证据与触发条件。
_Avoid_: 建议、工单

**示范消化率**：
靠应求助示范才消化掉的失败所占比例；不计入自愈率。

**失败研究 worker**：
`research/research.ts`：一次失败运行的轨迹摘要（带步数/字符预算）交给低频角色模型（evolution / learning），产出根因层级、可选的技能补丁与可选提案；补丁走 SkillManager（agent 身份），提案进 ProposalQueue；台账 `research-processed.json` 按 runId 幂等；dryRun 不落盘。

**研究摘要**：
`research/digest.ts`：给研究 worker 的精简经过（任务、app 与页面、结果与失败标签、步骤 ✓/✗/守卫、协助请求），不含截图/控件树，超步数或超字数时截断并标注。

**研究台账**：
`evolution/research-processed.json`：研究过的 runId；`evolution/research-state.json` 记空闲扫描的 lastRunAt/runCount（默认 24 小时间隔，首次只记时钟）。

**周期快照**：
`telemetry.ts` 的 `EvolutionSnapshot`：从轨迹摘要聚合出的结构化统计（运行数、成败、失败标签分布、按 app、模型调用/超时/费用、动作失败/守卫拦截、成功经验）。只含聚合事实，不含任务原文、输入文字、控件文字、动作参数或截图引用；账号 ID 在 `scopeKey` 里只留哈希。

**失败簇**：
`analyzer.ts`：按「失败标签 + app」聚合的失败统计（次数、apps、runIds、首末时间）；`proposalsFromAnalysis` 再按失败标签跨 app 汇总，同一类失败在至少 3 个 app 上出现且达到 3 次时生成带证据的待审提案（perception / judge_error 只建议 training_data）。环境失败与人为取消不生成提案。

**进化周期**：
`cycle.ts` 的 `runEvolutionCycle`：一次可重跑的周期——抽象入库 → 读增量摘要 → 分析快照与失败簇 → 提案触发 → 落盘（`snapshot.json` / `failure-clusters.json` / `proposals.json` / `cycle-report.json`）→ 脱敏上报包。分析账本 `analysis-ledger.json` 按 runId 去重；`dry-run` 不写文件；模型失败只记 `warnings`。CLI：`scripts/evolution-cycle.ts`；RPC：`evolution.cycle`（默认 24 小时间隔，首次只记时钟，`force` 跳过）。

**跨运行失败聚类**：
`research/clusters.ts`：把未研究过的失败运行按「app + 失败标签」归簇，研究时把「同类失败共 N 次」作为背景交给研究 worker。
