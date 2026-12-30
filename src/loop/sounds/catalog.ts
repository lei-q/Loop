/** Rendered from otofx 0.1.2 at 44.1 kHz, mono. See public/sounds/LICENSE.txt. */
export const durations = {
  release: 100, bloom: 800, notify: 220, expand: 170, complete: 420, collapse: 170,
  ding: 820, success: 330, chime: 410, alert: 270, error: 220,
};
export type Cue = keyof typeof durations;
export const cues = Object.keys(durations) as Cue[];

export const scenes = {
  send:     ["AI 对话", "发送消息", "release", true, 1],
  reply:    ["AI 对话", "回复完成", "bloom", true, 1],
  question: ["AI 对话", "等待补充信息", "notify", true, 3],
  approval: ["AI 对话", "等待操作授权", "notify", true, 3],
  start:    ["自动化", "任务开始", "expand", false, 1],
  done:     ["自动化", "任务完成", "complete", true, 2],
  failure:  ["自动化", "任务失败", "collapse", true, 4],
  takeover: ["自动化", "需要人工接管", "ding", true, 5],
  batch:    ["自动化", "批量任务全部结束", "complete", true, 2],
  connect:  ["设备", "手机连接成功", "success", false, 1],
  offline:  ["设备", "手机意外断连", "collapse", true, 4],
  recover:  ["设备", "手机连接恢复", "success", false, 1],
  mismatch: ["设备", "设备身份异常", "ding", true, 5],
  lead:     ["业务", "发现商务咨询", "chime", true, 3],
  material: ["业务", "收到新素材", "notify", false, 1],
  transfer: ["业务", "文件传输完成", "success", true, 2],
} as const;
export type Scene = keyof typeof scenes;
export const ids = Object.keys(scenes) as Scene[];
export type Preferences = {
  enabled: boolean;
  volume: number;
  sounds: Record<Scene, { enabled: boolean; cue: Cue }>;
};

export function preferences(raw?: string | null): Preferences {
  let data: Partial<Preferences> = {};
  try { data = JSON.parse(raw || "{}") ?? {}; } catch { /* A damaged entry should not break startup. */ }
  const sounds = {} as Preferences["sounds"];
  for (const id of ids) {
    const option = data.sounds?.[id];
    sounds[id] = {
      enabled: typeof option?.enabled === "boolean" ? option.enabled : scenes[id][3],
      cue: option && cues.includes(option.cue) ? option.cue : scenes[id][2],
    };
  }
  return {
    enabled: data.enabled !== false,
    volume: typeof data.volume === "number" ? Math.max(0, Math.min(100, Math.round(data.volume))) : 55,
    sounds,
  };
}

export type Signal = { scene: Scene; id: string; thread?: string };
export const readingVolume = 0.4;
/** Coalesce coincident completions before filtering. A muted batch must not play single-task sounds. */
export function choose(signals: Signal[], prefs: Preferences): Signal | undefined {
  if (!prefs.enabled || !prefs.volume) return;
  const batch = new Set(signals.filter(s => s.scene === "done").map(s => s.id)).size > 1;
  let best: Signal | undefined;
  for (const signal of signals) {
    const scene = batch && signal.scene === "done" ? "batch" : signal.scene;
    if (!prefs.sounds[scene].enabled) continue;
    if (!best || scenes[scene][4] >= scenes[best.scene][4]) best = { ...signal, scene };
  }
  return best;
}
