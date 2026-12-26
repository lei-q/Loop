export const groups = {
  turn: "主 Agent",
  policy: "提示词",
  catalog: "技能目录",
  selected: "手选技能",
  skill: "读取技能",
  file: "技能文件",
  flow: "执行流程",
  script: "自动化脚本",
  tool: "工具",
  memory: "记忆",
  context: "上下文",
  model: "模型",
  pc: "Codex",
  phone: "手机",
  plugin: "插件",
  gap: "记录不完整",
};
export const phases = {
  start: "执行中",
  done: "完成",
  loaded: "已加载",
  failed: "失败",
  pending: "待确认",
  stopped: "停止",
  retry: "重试",
  called: "已调用",
  offered: "已提供",
};
export type TraceEvent = {
  run: string;
  span: string;
  parent?: string;
  at: number;
  order: number;
  kind: keyof typeof groups;
  state: keyof typeof phases;
  name: string;
  target?: string;
  rev?: string;
  source?: string;
  chars?: number;
  hits?: number;
  ms?: number;
  input?: number;
  output?: number;
  preview?: string;
  catalog?: string[];
  partial?: boolean;
};
export type TraceTicket = { id: string; until: number; level: "trace" | "deep" };
export type Mark = {
  expected: string;
  verdict: "match" | "miss" | "wrong" | "execution" | "unknown";
  note: string;
};
export type TraceResponse = {
  now: number;
  devices: {
    id: string;
    alias: string;
    os: string;
    version: string;
    online: boolean;
    ai: boolean;
    ready: boolean;
    expires: number;
    level?: TraceTicket["level"];
    capture?: TraceTicket;
  }[];
  id: string;
  runs: {
    run: string;
    at: number;
    last: number;
    n: number;
    current: boolean;
    label?: string;
    version: string;
    mark?: Mark;
  }[];
  run: string;
  events: TraceEvent[];
  clipped: boolean;
  analysis?: string;
};
