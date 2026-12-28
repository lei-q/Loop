---
name: sma-troubleshooting
description: SMA 安装、设备离线、会话冲突、登录失败和结果不确定时的处理。
---

设置 → 环境与云机 → SMA 插件中查看当前阶段。首次安装会准备 Python、Node、Java、Appium 与驱动；等待安装完成。取消后可以重试。插件停用时到插件设置启用。adb 未找到时先在 Loop 确认设备连接和调试授权。

partial 表示有部分证据，先读原文和停止原因。回执预览被截断时用 phone_task_result 读取剩余记录。只读采集没有分析结果时利用原文继续分析，缺行时核对当前目标后只补缺段。带互动、提交不明、会话未释放、用户停止或安全验证时不要自动补跑。

queued 表示等待，running 表示执行中。需要中断时使用任务卡停止并等候清理。needs_user 时核实登录、权限和当前账号。succeeded 只报告回执覆盖的事实。failed 时先确认原因和已发生的动作。cancelled 或 outcome_unknown 时检查手机和平台记录，尤其是发布、评论或发送。禁止据此自动重试、切换其他执行器补发。UiAutomator2 会话未释放时先等待清理并核实设备状态。
