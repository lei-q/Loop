/** 真机验收只从标准输入读当前树并返回结构结论，不记录页面原文。 */
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { Perception, type RawFrame } from "../../src/device/perception.ts";
import { pageFeatures } from "../../src/execution/page-features.ts";
import { containerSwipe } from "../../src/execution/scroll.ts";
import { PrimitiveManifest, RuleBook } from "../../src/governance/aggregates.ts";
import { classify, decide, type GuardInput } from "../../src/governance/guard.ts";
import { scrollRegion } from "../../src/shared/page-features.ts";

export function inspectPage(scene: string, frame: RawFrame) {
  const obs = new Perception().observe(frame);
  const screen = obs.screen;
  if (!screen || !obs.fingerprint || obs.popup || obs.popupDismiss || obs.captureBlocked) return null;
  if (scene === "chat" || scene === "search") {
    if (obs.package !== "com.tencent.mm" || obs.inputRole !== scene || !obs.inputFocused) return null;
    const features = pageFeatures(obs);
    if (scene === "chat" ? features !== undefined : !features?.input) return null;
    const input: GuardInput = {
      app: obs.package,
      activity: obs.activity,
      pageKind: obs.pageKind,
      pageTexts: obs.texts,
      inputFocused: obs.inputFocused,
      channel: "L0",
      primitive: "act.key",
      args: { key: "ENTER" },
      target: null,
      targetKey: null,
    };
    const decision = decide(classify(input, new RuleBook().rulesFor(obs.package), new PrimitiveManifest()), input, {
      mode: "execution",
      stopAtCommit: true,
      autonomy: null,
      hasInverse: false,
      subgoalRequiresSocial: false,
      socialQuotaRemaining: 0,
    });
    if (decision.verdict !== "block") return null;
    return { scene, focus: true, enter: decision.verdict, features: !!features };
  }
  if (
    obs.package !== "com.sankuai.meituan" ||
    !obs.activity ||
    obs.activity.includes(".homepage.") ||
    obs.inputFocused ||
    !["left", "right", "bottom"].includes(scene)
  )
    return null;
  const lists = obs.elements?.filter((e) => e.scrollable && e.enabled !== false) ?? [];
  const region = (name: string) => lists.filter((e) => scrollRegion(e.bounds, screen) === name);
  const targets = region(scene);
  if (targets.length !== 1) return null;
  const target = targets[0]!;
  if (scene !== "bottom") {
    const left = region("left"),
      right = region("right");
    if (left.length !== 1 || right.length !== 1) return null;
    const [, top, edge, bottom] = left[0]!.bounds;
    const [start, y, , end] = right[0]!.bounds;
    if (edge > start || Math.min(bottom, end) - Math.max(top, y) < screen.height * 0.2) return null;
  }
  if (!containerSwipe(obs, target, "up")) return null;
  return { scene, bounds: target.bounds };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { scene, frame } = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(inspectPage(scene, frame)));
}
