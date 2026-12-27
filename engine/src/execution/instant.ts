import type { Observation, PlannedAction, ScreenElement } from "./loop.ts";
import { containerSwipe, swipePixels } from "./scroll.ts";

export type Gesture = "up" | "down" | "left" | "right" | "home" | "back";

/** Whole commands only. A gesture followed by a request to read something still needs planning. */
export function gestureOnly(text: string): Gesture | undefined {
  const goal = text.trim().replace(/[。！!]+$/u, "").trim();
  if (goal === "返回上一页" || goal === "手机返回上一页") return "back";
  if (goal === "回到手机桌面" || goal === "返回手机桌面") return "home";
  const match = /^(?:请)?(?:帮我)?(?:在)?(?:手机上?|当前页面|当前屏幕)?(?:往|向)?([上下左右])滑动?\s*(?:一|1)(?:次|下)$/u.exec(goal);
  const directions = { 上: "up", 下: "down", 左: "left", 右: "right" } as const;
  return match ? directions[match[1] as keyof typeof directions] : undefined;
}

function available(obs: Observation) {
  return !!obs.fingerprint && !!obs.activity && !!obs.screen && !obs.screenOnly && !obs.popup && !obs.popupDismiss && !obs.captureBlocked;
}

export function gestureAction(gesture: Gesture, obs: Observation): PlannedAction | null {
  if (!available(obs)) return null;
  const base = { channel: "L0", target: null, targetKey: null, inverse: null } as const;
  if (gesture === "home" || gesture === "back") return { ...base, primitive: "act." + gesture, args: {} };
  const { width, height } = obs.screen!;
  const panels = obs.elements?.filter(e => e.scrollable && e.enabled !== false &&
    e.bounds[0] <= width / 2 && e.bounds[2] > width / 2 && e.bounds[1] <= height / 2 && e.bounds[3] > height / 2) ?? [];
  if (panels.length > 1) return null;
  // Keep part of the previous viewport visible for the independent anchor check.
  const ratio = 0.55;
  const args = panels.length ? containerSwipe(obs, panels[0]!, gesture, ratio) : swipePixels({ direction: gesture, ratio }, obs.screen);
  return args ? { ...base, primitive: "act.swipe", args: { ...args, durationMs: 240 } } : null;
}

function anchors(obs: Observation, bounds: ScreenElement["bounds"]) {
  const [left, top, right, bottom] = bounds;
  const points = new Map<string, [number, number] | null>();
  for (const e of obs.elements ?? []) {
    if (e.scrollable || e.labelFromChildren || e.editable || (!e.text && !e.desc)) continue;
    const [l, t, r, b] = e.bounds;
    const x = (l + r) / 2, y = (t + b) / 2;
    // A partially visible card can be the only shared anchor after a fling.
    if (r <= left || l >= right || b <= top || t >= bottom) continue;
    const key = JSON.stringify([e.resourceId, e.text, e.desc]);
    points.set(key, points.has(key) ? null : [x, y]);
  }
  return points;
}

/** A device receipt proves injection. The visible page must independently confirm the requested change. */
export function gestureEvidence(gesture: Gesture, action: PlannedAction, before: Observation, after: Observation): string | null {
  if (!available(after)) return null;
  if (gesture === "home") {
    return /launcher|[.]home$/i.test(after.package) && after.package !== before.package ? "已回到手机桌面。" : null;
  }
  if (gesture === "back") {
    if (before.windowId !== undefined && after.windowId !== undefined && before.windowId !== after.windowId) {
      return "已返回，手机窗口已切换。";
    }
    if (before.inputFocused && !after.inputFocused && before.activity === after.activity) return null;
    return after.activity !== before.activity || after.package !== before.package || after.fingerprint !== before.fingerprint
      ? "已返回，手机页面已变化。" : null;
  }
  const screen = before.screen!;
  if (before.package !== after.package || before.activity !== after.activity || before.windowId !== after.windowId ||
      screen.width !== after.screen!.width || screen.height !== after.screen!.height) return null;
  const bounds = action.args.container as ScreenElement["bounds"] | undefined;
  const region: ScreenElement["bounds"] = bounds ?? [0, screen.height * 0.08, screen.width, screen.height * 0.94];
  const prior = anchors(before, region);
  const next = anchors(after, region);
  const axis = gesture === "up" || gesture === "down" ? 1 : 0;
  const sign = gesture === "up" || gesture === "left" ? -1 : 1;
  for (const [key, point] of next) {
    if (!point) continue;
    const old = prior.get(key);
    if (old && (point[axis] - old[axis]) * sign >= 16) return "已滑动一次，已确认页面内容移动。";
  }
  return null;
}
