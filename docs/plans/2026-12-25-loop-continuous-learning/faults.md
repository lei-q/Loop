# 故障演练记录

2026-12-26 · 代码基线 9b3c17c · 验收提交 7187e17 · 本机临时分区、模拟设备、回环 HTTP 和 HTTPS。真机数据见[设备验证](devices.md)。

| 故障 | 核对结果 | 复跑证据 |
|---|---|---|
| 编辑派发后掉线、重入、重复请求 | 结果未知即停止，保留核对提示。重复编号走缓存，重复结果与新编号重复操作分列 | [宿主](../../../crates/loop-core/src/engine_host.rs)、[计数](../../../crates/loop-core/src/engine_host/metrics.rs) |
| 缺模型、超时、并发、先启动周期晚返回 | 同一运行只调用一次复核，待办重开后可处理，较旧周期无法覆盖新快照 | [进化周期](../../../engine/src/evolution/cycle.test.ts) |
| 跨版本、错误布局、同名控件、输入焦点、提交、跨应用、重复派发 | 错误入口交回规划器，旧签名、篡改和依赖不一致无法安装 | [首次使用](../../../cloud/src/first-use.test.ts)、[守卫](../../../cloud/src/navigation-checks.ts) |
| 收包回执丢失、凭据轮换与吊销中断 | 新进程恢复原操作，重传同编号得到 duplicate，数据库仅一包，轮换及吊销各一项审计 | [签名交换](../../../cloud/src/exchange.test.ts)、[待发队列](../../../engine/src/feedback/cloud-outbox.test.ts) |
| 安装失败、样本减少、超费、事故和断网 | 拒收单列，缺测阻止扩量，事故触发本机停用与服务端撤回，重连完成回退 | [分发](../../../cloud/src/service.test.ts)、[重连](../../../engine/src/feedback/idle-sync.test.ts) |
| 过期包收到历史样本 | 保留旧版审核记录。独立、近期的新样本足够才生成续发版，重新审核，撤回后重传无效 | [到期续发](../../../cloud/src/service.test.ts) |
| 微信输入框被裁剪、语音聊天、跨应用焦点与旧样本重传 | 合成界面覆盖第 120 项之后的输入框和会话过渡帧。正常搜索、语音会话及旧版轨迹共 3 次成功，只有搜索形成 1 条入口证据。旧待发包在上传前隔离，旧导航包在首次拉取前暂停 | [页面感知](../../../engine/src/device/perception.test.ts)、[执行与统计](../../../engine/src/execution/loop.test.ts)、[旧库升级](../../../cloud/src/service.test.ts) |
| Lens 候选端返回 503 | 保存基线输出，历史标为未完成，无法审核通过，原快照过期或模型变更后停止 | [Lens](../../../agent/eval/console/lens.test.ts) |

复跑命令见[实施计划第 10 节](../2026-12-25-loop-continuous-learning.md#10-交付检查表)。回退时先停止在途任务、关闭同步并保留审计，确认知识库完成待恢复写入，再成对切换宿主和引擎。真实用户断网比例、生产服务故障与恢复时间待受控试点采集。
