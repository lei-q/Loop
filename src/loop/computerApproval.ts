import type { Approval } from "./api";

export const isComputerApproval = (cur: Approval) =>
  cur.kind === "computer" || (cur.server === "Codex" && cur.tool === "computer");

export function computerAction(cur: Approval) {
  let p: Record<string, any> = {};
  try { p = JSON.parse(cur.args) || {}; } catch { /* Keep the original in details. */ }
  const cmd = typeof p.command === "string" ? p.command : "";
  const fs = p.permissions?.fileSystem ?? p.additionalPermissions?.fileSystem;
  const host = p.networkApprovalContext?.host;
  const network = (typeof host==="string" && host) || p.permissions?.network?.enabled || p.additionalPermissions?.network?.enabled;
  const paths = (value: unknown) => Array.isArray(value) ? value.filter(x => typeof x === "string").join("、") : "";
  const read = paths(fs?.read);
  const write = paths(fs?.write) || (typeof p.grantRoot === "string" ? p.grantRoot : "");
  const scope = [
    typeof p.cwd === "string" && "运行位置 · " + (/[\\/]workspace[\\/]computer_[a-z0-9]+[\\/]?$/i.test(p.cwd) ? "本次任务的工作区" : p.cwd),
    read && "可读取 · " + read,
    write && "可修改 · " + write,
    network && ("访问网络" + (typeof network === "string" ? " · " + network : "")),
  ].filter(Boolean);
  const simple = !/[;&|><\n]/.test(cmd);
  const title = /\b(?:rm|del|remove-item|rmdir|unlink)\b/i.test(cmd) ? "这一步可能删除文件"
    : cur.operation === "item/fileChange/requestApproval" || write ? "允许 Loop 修改文件吗？"
    : network ? "允许 Loop 访问网络吗？"
    : !cmd && read ? "允许 Loop 读取文件吗？"
    : simple && /\bffprobe\b/i.test(cmd) ? "允许 Loop 检查媒体文件吗？"
    : simple && /\b(?:get-childitem|get-location|ls|dir|pwd)\b/i.test(cmd) ? "允许 Loop 检查文件夹吗？"
    : "允许 Loop 在电脑上运行命令吗？";
  const reason = typeof p.reason === "string" && /[\u4e00-\u9fa5]/.test(p.reason) && !/[{}`]|^-?\w+\.exe\b/i.test(p.reason)
    ? p.reason.trim().slice(0,150) : "";
  const notice = cur.tainted ? "操作可能受网页或外部内容影响，请核对后只允许本次。" :
    cmd ? "命令可能读写本机文件。请核对操作，5 分钟内未确认会自动取消。" : "请核对访问范围，5 分钟内未确认会自动取消。";
  return { title, scope, reason, notice };
}
