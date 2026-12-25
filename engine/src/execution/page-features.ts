import { ANCHORS, layoutOf, type PageFeatures, type Region } from "../shared/page-features.ts";
import type { Observation } from "./loop.ts";

export function pageFeatures(obs: Observation): PageFeatures | undefined {
  if (!obs.fingerprint || obs.screenOnly || obs.popup || obs.popupDismiss || obs.captureBlocked || !obs.elements?.length) return;
  const names = new Set<string>();
  const regions = new Set<Region>();
  let input = false;
  for (const el of obs.elements) {
    if (el.editable) input = true;
    else if (!el.labelFromChildren) {
      names.add(el.text);
      names.add(el.desc);
    }
    if (!el.scrollable || !obs.screen || el.enabled === false) continue;
    const [l, t, r, b] = el.bounds;
    const { width, height } = obs.screen;
    if (r <= width * 0.45) regions.add("left");
    else if (l >= width * 0.15 && r > width * 0.75) regions.add("right");
    else if (t >= height * 0.3) regions.add("bottom");
    else if (b <= height * 0.4) regions.add("top");
    else regions.add("main");
  }
  const anchors = ANCHORS.filter(a => names.has(a));
  if (!anchors.length && !regions.size && !input) return;
  return { layout: layoutOf(obs.screen), anchors, containers: [...regions].sort(), input, dynamic: false };
}
