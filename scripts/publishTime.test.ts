import { expect, test } from "bun:test";
import { planTime, wallTime } from "../src/loop/publishTime";

test("each account gets 09:00 in its own zone, including winter, summer and fractional offsets", () => {
  for (const [date, zone, utc] of [
    ["2030-07-01", "Asia/Shanghai", "2030-07-01T01:00Z"],
    ["2030-07-01", "America/New_York", "2030-07-01T13:00Z"],
    ["2030-01-01", "America/New_York", "2030-01-01T14:00Z"],
    ["2030-01-01", "Asia/Kathmandu", "2030-01-01T03:15Z"],
    ["2030-01-01", "Pacific/Auckland", "2029-12-31T20:00Z"],
  ]) {
    const value = date + "T09:00";
    expect(planTime(value, zone, 0)).toEqual({ plannedAt: Date.parse(utc), publishZone: zone });
    expect(wallTime(Date.parse(utc), zone)).toBe(value);
  }
});

test("reject gaps, repeated hours, invalid dates and missing zones", () => {
  for (const value of ["2030-03-10T02:30", "2030-11-03T01:30", "2030-02-30T09:00", ""]) {
    expect(planTime(value, "America/New_York", 0).error).toBeTruthy();
  }
  expect(planTime("2030-07-01T09:00", undefined, 0).error).toBeTruthy();
  expect(planTime("2030-07-01T09:00", "Invalid/Zone", 0).error).toBeTruthy();
});

test("a time already past in one account is never moved silently to tomorrow", () => {
  const now = Date.parse("2030-07-01T01:00Z");
  expect(planTime("2030-07-01T09:00", "Asia/Shanghai", now).error).toBeTruthy();
  expect(planTime("2030-07-01T09:00", "America/New_York", now).plannedAt).toBeGreaterThan(now);
});
