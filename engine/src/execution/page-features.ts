import { ANCHORS, layoutOf, scrollRegion, type PageFeatures, type Region } from "../shared/page-features.ts";
import type { Observation } from "./loop.ts";

export function pageFeatures(obs: Observation): PageFeatures | undefined {
  if (obs.package === "com.tencent.mm" && (obs.pageKind === "chat" ||
    (obs.elements?.some(e => e.editable) && obs.inputRole !== "search"))) return;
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
    regions.add(scrollRegion(el.bounds, obs.screen));
  }
  const anchors = ANCHORS.filter(a => names.has(a));
  if (!anchors.length && !regions.size && !input) return;
  return { layout: layoutOf(obs.screen), anchors, containers: [...regions].sort(), input, dynamic: false };
}
