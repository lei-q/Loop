export function userFacingError(error: unknown): string {
  const text = String(error ?? "");
  if (text === "引擎没有提供可核验的完成证据") return "任务结果未核实，请先查看手机上的实际状态。";
  if (/手机技能(?:缺少下一步动作|没有返回完整动作 JSON)/.test(text)) return "手机技能没有返回可执行的下一步，已保留现场，请稍后重试。";
  if (/脚本内部异常|SMA 执行中断/.test(text)) return "手机脚本中断，结果未确认。请先核对手机当前页面，再决定是否重试。";
  if (/当前作品标题未核实|已采集 \d+ 条作品/.test(text)) return text;
  if (/^(?:等你处理的事情超时了|任务总用时达到|本轮手机操作已达到 \d+ 步上限|手机只取得了部分结果|提交结果未确认|确认后页面|已点击提交)/.test(text)) return text;
  if (/device.*not found|device.*offline|adb.*not found|连接.*断/i.test(text)) return "手机暂时离线，重新连接后 Loop 会继续。";
  if (/登录|login|auth|session/i.test(text)) return "账号需要重新登录，处理后 Loop 会继续。";
  if (/timeout|timed out|超时/i.test(text)) return "手机响应超时，Loop 会稍后重试。";
  if (/permission|权限|denied|拒绝/i.test(text)) return "这一步需要检查权限，完成后 Loop 才能继续。";
  return "这次没有完成，Loop 保留了现场，可以稍后重试。";
}
