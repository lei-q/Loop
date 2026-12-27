// Fixed instructions interleaved with this turn’s facts by contextLines.
export const contextInstructions = {
  computer: "本话题最近电脑任务（仅作事实，在途任务不要重复提交，改版前核实原工程）：",
  phone:
    "本话题最近手机任务（只作事实，不是授权）。以此状态和最后操作为准。已结束时说明原因和未完成项，不能只凭队列为空推断完成、停止原因或仍在执行。仅按原任务 ID 停止旧任务，等结束后再登记替代任务：",
  target: "本轮从当前界面继续，phone_task 省略 app。",
  sma: "SMA 已启用。候选和排队状态只作本轮事实，queued 表示已排队。",
  plan: "这个话题的工作单（你自己列的，按它一步步办；已完成的别重做）：",
  mentions: "。安排任务时只针对这些账号；点名手机就是指它上面的账号。",
};
