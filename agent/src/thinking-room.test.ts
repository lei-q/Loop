import { describe, expect, test } from "bun:test";
import { withThinkingRoom } from "../phone/errand";
import type { JsonAnswer } from "../models/lenient";

const ok = (text: string): JsonAnswer => ({ text, usage: { outputTokens: 10 }, finishReason: "stop" });
const cutOff = (text: string): JsonAnswer => ({ text, usage: { outputTokens: 6000 }, finishReason: "length" });

/** A call that answers from a script, one entry per call, and remembers the room it was given. */
const scripted = (...answers: (JsonAnswer | Error)[]) => {
  const rooms: number[] = [];
  const run = async (max: number): Promise<JsonAnswer> => {
    rooms.push(max);
    const a = answers[rooms.length - 1];
    if (a instanceof Error) throw a;
    return a;
  };
  return { run, rooms };
};

describe("an answer that comes after the model's thinking", () => {
  test("an answer that fits is taken at once, with the usual room", async () => {
    const s = scripted(ok('{"verdict":"ok"}'));
    expect((await withThinkingRoom(s.run)).text).toBe('{"verdict":"ok"}');
    expect(s.rooms).toEqual([6000]);
  });

  test("half a JSON (the thinking used the room) is asked again with more, and that answer is the one taken", async () => {
    const s = scripted(cutOff('{"verdict": "not_done", "missing": "第 5 个视频的'), ok('{"verdict":"not_done","missing":"第 5 个视频的标题没读到"}'));
    expect((await withThinkingRoom(s.run)).text).toContain("没读到");
    expect(s.rooms).toEqual([6000, 16000]);
  });

  test("nothing at all (the thinking used all of it) is asked again too", async () => {
    const s = scripted(new Error("模型这次没有返回内容（输出太长被截断）"), ok('{"verdict":"ok"}'));
    expect((await withThinkingRoom(s.run)).text).toBe('{"verdict":"ok"}');
    expect(s.rooms).toEqual([6000, 16000]);
  });

  test("still cut off with the most room: it fails saying so, and asks no more", async () => {
    const s = scripted(cutOff("{"), cutOff("{"));
    await expect(withThinkingRoom(s.run)).rejects.toThrow("被截断");
    expect(s.rooms).toEqual([6000, 16000]);
  });

  test("any other error goes up at once: more room would not change it", async () => {
    const s = scripted(new Error("503 overloaded"), ok("{}"));
    await expect(withThinkingRoom(s.run)).rejects.toThrow("503");
    expect(s.rooms).toEqual([6000]);
  });
});
