import { validLocator, type Locator } from "../shared/protocol.ts";
import type { TargetElement } from "../trajectory/events.ts";
import type { ScreenElement } from "./loop.ts";

/** 只在同一观察帧内定位。模型、示范和技能都不能以旧坐标替代缺失的控件。 */
export function resolveLocator(
  elements: readonly ScreenElement[],
  source: Locator,
  longPress = false,
): (TargetElement & { bounds: ScreenElement["bounds"] }) | { reason: string } {
  const { text, content_desc, resource_id } = source;
  const label = text || content_desc || resource_id;
  const locator = {
    ...(text ? { text } : {}),
    ...(content_desc ? { content_desc } : {}),
    ...(resource_id ? { resource_id } : {}),
  };
  if (!validLocator(locator)) return { reason: "缺少稳定的目标定位信息" };
  const matches = elements.filter(
    (e) =>
      (!text || (!e.labelFromChildren && e.text === text)) &&
      (!content_desc || e.desc === content_desc) &&
      (!resource_id || e.resourceId === resource_id),
  );
  if (!matches.length) return { reason: "屏幕上找不到「" + label + "」" };
  if (matches.length > 1) return { reason: "屏幕上有多个「" + label + "」，无法唯一定位" };
  const hit = matches[0]!;
  if (hit.enabled === false) return { reason: "「" + label + "」当前不可点" };
  if (longPress && !hit.longClickable) return { reason: "该控件不支持长按" };
  return {
    ...locator,
    locator,
    ...(hit.text && !hit.labelFromChildren ? { text: hit.text } : {}),
    ...(hit.desc ? { content_desc: hit.desc } : {}),
    ...(hit.labelFromChildren ? { label: hit.text } : {}),
    bounds: hit.bounds,
  };
}
