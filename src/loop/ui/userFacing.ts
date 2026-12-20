export function userFacingError(error: unknown): string {
  const text = String(error ?? "");
  if (/device.*not found|device.*offline|adb.*not found|连接.*断/i.test(text)) return "手机暂时离线，重新连接后 Loop 会继续。";
  if (/登录|login|auth|session/i.test(text)) return "账号需要重新登录，处理后 Loop 会继续。";
  if (/timeout|timed out|超时/i.test(text)) return "手机响应超时，Loop 会稍后重试。";
  if (/permission|权限|denied|拒绝/i.test(text)) return "这一步需要检查权限，完成后 Loop 才能继续。";
  return "这次没有完成，Loop 保留了现场，可以稍后重试。";
}
