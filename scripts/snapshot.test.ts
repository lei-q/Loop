import { expect, test } from "bun:test";
import { snapshotReader } from "../src/loop/snapshot";

test("share reads per snapshot and parameter, retry failed reads", async () => {
  let calls = 0;
  const read = snapshotReader(async (week: number) => {
    calls++;
    if (week < 0) throw Error("offline");
    return week;
  });
  const today = {};
  const first = read(today, 0);
  expect(read(today, 0)).toBe(first);
  await first;
  expect(read(today, 0)).toBe(first);
  await read(today, 7);
  await read({}, 7);
  expect(calls).toBe(3);
  await expect(read(today, -1)).rejects.toThrow("offline");
  await expect(read(today, -1)).rejects.toThrow("offline");
  expect(calls).toBe(5);
});
