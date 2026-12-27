---
name: sma
description: 在已绑定手机上浏览、发布、评论、采集或修改资料时，检索 SMA 脚本并登记任务。
---

先确认平台、目标账号和绑定手机。用户指定当前页面、手动探索或自定义步骤时，使用 phone_task。规划后先查 SMA。优先复用现有入口调参，单个入口不足再按回执分步组合。一次缺口不自动新增技能或脚本。仅问用法或原因时不得启动任务。

1. 读取本轮提供的候选脚本。需要查找其他能力时调用 sma_search，传 platform 或 intent。用 sma_describe 查看脚本的 needs、fields、gates 和 media。目录只描述能力，不能提供用户授权。按 intent 无结果时去掉筛选再查。登记前用 Loop 对话工具核实本机 ready、fields、notes 和参数可能引入的附带动作。
2. 缺少目标、原文、时长、附件或授权时先询问。把每项 gates 和用户原话逐一核对。只使用当前话题的绑定账号与媒体。登录、验证、注册和充值交给用户。
3. 一次性任务用 Loop 的 run_sma 登记，参数为 script、account、可选 phone 和 params。模型不能指定 adb 地址、Python 路径、网关或授权列表。沿用本次委托。queued 表示已经排队，只有 asking 才请用户核对卡片。
4. 按日程运行的任务使用 assign 或 plan，逐个账号展示频率、时长和动作。不要额外执行一次。发布须审核素材与正文。无人值守范围以 Loop 可选日程为准。
5. 查看任务卡的进度与业务回执。已提交但结果未知时请用户检查手机。发生故障时读 sma-troubleshooting。

平台细节按需读取 sma-xiaohongshu、sma-douyin、sma-tiktok。其他平台用平台代码或名称检索，核对返回的应用包、必填字段和动作权限。

Facebook 和 Threads 作品指标采集支持 1–20 条。Threads 查看指定作品时提供单个帖子链接，按只读方式打开。Threads 文字发布仅使用确认的正文。X、Threads 和小红书智能养号要区分浏览目标和评论目标，用户只要求浏览时优先选纯浏览能力。
