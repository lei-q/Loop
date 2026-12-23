import { Temporal } from "@js-temporal/polyfill";

import type { PublishTime } from "../../spaces/sdk";

// A datetime-local input is a wall clock reading. Never parse it in the host time zone.
export function planTime(value: string, zone?: string, now = Date.now()): PublishTime {
  if (!zone) return { error: "请先设置账号发布时区" };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return { error: "请选择完整的发布日期和时间" };
  try {
    const local = Temporal.PlainDateTime.from(value);
    const plannedAt = local.toZonedDateTime(zone, { disambiguation: "reject" }).epochMilliseconds;
    if (plannedAt <= now) return { error: "当地时间已过，请选择未来的时间" };
    return { plannedAt, publishZone: zone };
  } catch {
    return { error: "请核对时区和日期，避开夏令时切换时跳过或重复的时段" };
  }
}

export function wallTime(at: number, zone: string) {
  return Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone)
    .toPlainDateTime().toString({ smallestUnit: "minute" });
}

export function publishLabel(at: number, zone?: string | null) {
  const host = wallTime(at, Temporal.Now.timeZoneId()).replace("T", " ");
  if (!zone) return "本机 " + host;
  try {
    const local = wallTime(at, zone).replace("T", " ");
    return local + " · " + zone + (local === host ? "（与本机相同）" : " · 本机 " + host);
  } catch {
    return "本机 " + host + "（账号时区不可用）";
  }
}
