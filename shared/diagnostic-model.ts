export const areas = {
  app: "主程序",
  agent: "主 Agent",
  skill: "技能",
  tool: "工具",
  pc: "电脑与 Codex",
  phone: "手机执行",
  model: "模型",
  plugin: "插件",
};
export type Area = keyof typeof areas;
export const modules = Object.keys(areas) as Area[];
export const states = {
  warning: "警告",
  start: "开始",
  step: "执行中",
  done: "完成",
  failed: "失败",
  retry: "重试",
  stopped: "停止",
};
export const reasons = {
  none: ["正常", ""],
  unknown: ["未分类", "核对失败前的调用和版本，必要时在原设备复现。"],
  motion: ["MotionHarness", "核对 Codex 环境中的插件安装和版本。"],
  timeout: ["超时", "核对服务响应时间、任务超时设置和网络。"],
  permission: ["权限不足", "在原设备检查系统权限和任务授权。"],
  quota: ["限流", "检查模型配额和并发量。"],
  offline: ["连接中断", "核对设备连接状态与重连记录。"],
  missing: ["未找到目标", "核对组件安装、依赖路径或手机页面入口。"],
  network: ["网络异常", "核对网络连通性和代理配置。"],
  plugin: ["插件异常", "核对插件版本和运行依赖。"],
};
export const kinds = [
  "chat",
  "phone_task",
  "computer_task",
  "run_skill",
  "run_sma",
  "publish_post",
  "read_skill",
  "use_skill",
  "web_search",
  "fetch_page",
  "xhs.read_stats",
  "xhs.publish",
  "xhs.review",
  "other",
  "computer",
  "codex",
  "started",
  "progress",
  "finished",
  "error",
  "tool",
  "video",
  "errand",
  "flow",
  "vision",
  "auto",
  "ai",
  "human",
  "warn",
  "fault",
];
export type Policy = {
  level?: "trace" | "deep";
  modules: Area[];
  detail: boolean;
  auto: boolean;
  live: boolean;
  ai: boolean;
};
export type Item = {
  version?: string;
  at: number;
  area: Area;
  kind: string;
  state: keyof typeof states;
  ms: number | null;
  ref: number;
  cause: keyof typeof reasons;
  seq: number;
};
export type Head = {
  schema: 1;
  os: string;
  version: string;
  from: number;
  to: number;
  modules: Area[];
  detail: boolean;
  ai: boolean;
  truncated: boolean;
  log: boolean;
};
export type Device = Policy & {
  id: string;
  alias: string;
  version: string;
  os: string;
  last: number;
  expires: number;
  since: number;
  liveUntil: number;
  traceAck?: string;
  capture?: import("./live-trace").TraceTicket;
  online: boolean;
  pending?: Job;
  errors: number;
  source: "lan" | "file" | "local";
};
export type Job = { id: string; from: number; to: number; modules: Area[]; detail: boolean };
export type Report = { id: string; at: number; mode: string; head: Head; count: number };
export type View = {
  selected: string;
  ips: string[];
  listening: string;
  advertised: boolean;
  invite?: string;
  until?: number;
  devices: Device[];
  events: Item[];
  reports: Report[];
  audit: { at: number; note: string }[];
  now: number;
  more: boolean;
  findings: { label: string; devices: number; count: number }[];
  analysis?: string;
};
