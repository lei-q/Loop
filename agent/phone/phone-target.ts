import platforms from "../../src/loop/platforms.json";

export type App = { name: string; package: string };
export type Flow = { id: string; app?: string };
// undefined：没有唯一指定，交给对话结合上下文决定。null：必须从前台继续。
export type Target = string | null | undefined;
const byId = new Map(platforms.map(p => [p.id, p.package]));
export const xhsApp = byId.get("xhs")!;
export const accountApp = (id?: string) => id?.startsWith("app:") ? id.slice(4) : byId.get(id ?? "");
export const isAccountSkill = (id: string) => id.startsWith("xhs.") ||
  (id.endsWith(".profile_sync") && byId.has(id.slice(0, -".profile_sync".length)));
export const flowApp = (flow: Flow) => flow.app || byId.get(flow.id.split(".")[0]);
export const fits = (target: Target, app?: string) => target === undefined || target === app;
export const asksWarmup = (text: string) => /养号|warmup/i.test(text) && !/(?:不要|不用|别|不是|禁止)\s*养号/.test(text);

// 只认目标位置的名称，不拿「笔记、视频、点赞」等动作猜平台。目录用于纠错，不是白名单。
const lead = /(?:^|[，,。！!；;：:、\n]|打开|点开|启动|进入|切换到|切到|操作|前往|转到|使用|用|在|去|上|到|刷|帮我|给我|把|和|以及)\s*$/;
const negative = /(?:不要|不用|不是|别|禁止|不许|不去|不在|不想|非|不)\s*(?:再|去|用|在|操作|打开|切到|切换到|进入|启动)*\s*$/;
const current = /(?:当前|现在|这个|本|前台|正在|已)(?:打开|使用|显示)?的?\s*(?:app|应用|软件|界面|页面|屏幕|程序)|(?:不要|别)切换应用/i;
const gesture = /^(?:请)?(?:帮我)?(?:再|继续)?\s*[往向]?[上下左右]?(?:滑|翻页|翻一页|滚动|返回上一页)/;

/** 未识别的「打开某应用」不能被擅自改成已知运营平台；其他包名交由设备核实。 */
export function ungroundedPlatform(text: string, app?: string): boolean {
  if (!app || !/^(?:请|帮我|请帮我)?(?:打开|启动|操作|进入)\s*\S/.test(text.trim())) return false;
  const input = text.toLowerCase();
  const aliases = platforms.filter(p => p.package === app);
  return aliases.length > 0 && !input.includes(app.toLowerCase()) &&
    !aliases.some(p => input.includes(p.name.toLowerCase()) || (p.id.length > 1 && input.includes(p.id)));
}

const knownApps = [...platforms, { name: "微信", package: byId.get("wechat")! }];

/** Only a complete app name can use the launch shortcut. Extra instructions keep the normal route. */
export function launchOnly(text: string, apps: App[] = []): boolean {
  const name = /^(?:请)?(?:帮我)?(?:只)?(?:打开|启动|点开)\s*(.+)$/u.exec(text)?.[1]?.toLowerCase();
  return !!name && [...apps, ...knownApps].some(app => app.name.toLowerCase() === name || app.package.toLowerCase() === name);
}

export function phoneTarget(text: string, apps: App[] = []): Target {
  const command = text.split("\n（附件：")[0].trim();
  const explicit = /^(?:请|帮我|请帮我)?(?:打开|启动|操作|使用|在|进入)\s*(?:包名[：:]?\s*)?((?!www\.)[a-zA-Z]\w*(?:\.[a-zA-Z]\w*){2,})(?![\w./])/.exec(command);
  if (explicit) return explicit[1];
  const input = command.toLowerCase()
    .replace(/(打开|启动|进入|操作|使用|在|用)\s*[「“"]([^」”"]+)[」”"]/g, "$1$2")
    .replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, "…")
    .replace(/(?:搜(?:索)?|输入|消息内容是|正文是)[^，,。；;\n]*/g, "…");
  const here = input.search(current);
  const names = [...apps, ...knownApps];
  // 同一位置优先用完整名称，例如「抖音极速版」而不是「抖音」。
  const matches = new Map<number, App>();
  for (const app of names) {
    if (!app.name) continue;
    const name = app.name.toLowerCase();
    for (let i = input.indexOf(name); i !== -1; i = input.indexOf(name, i + name.length)) {
      const before = input.slice(0, i);
      if (negative.test(before)) continue;
      const after = input.slice(i + name.length);
      if (!lead.test(before) && !(/给\s*$/.test(before) && /^\s*养号/.test(after))) continue;
      if (/^(?:官网|网站|网页版|链接)/.test(after)) continue;
      if (/^(?:极速版|国际版|专业版)/.test(after)) continue;
      if (/[a-z0-9]$/.test(name) && /^[a-z0-9]/.test(after)) continue;
      if (here >= 0 && i > here && !/(?:打开|启动|切到|切换到|进入)\s*$/.test(before)) continue;
      if ((matches.get(i)?.name.length ?? 0) < name.length) matches.set(i, app);
    }
  }
  // 跨应用工作单不能把第一步的包名强加给后续每一步。
  const targets = new Set([...matches.values()].map(a => a.package));
  if (targets.size > 1) return undefined;
  if (targets.size === 1) return [...targets][0];
  return here >= 0 || gesture.test(input) ? null : undefined;
}
