import { describe, expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { z } from "zod";
import { runAgent, type HarnessTool } from "../planner/harness";

const faux = () => {
  const core = createFauxCore({});
  const route = { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple }, apiKey: "k", route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } } };
  return { core, route: route as never };
};
const tool = (name: string, out: unknown): HarnessTool => ({ name, description: name, schema: z.object({}).passthrough(), execute: async () => out });
const run = (route: never, extra: Partial<Parameters<typeof runAgent>[0]> = {}) =>
  runAgent({ system: "s", history: [], prompt: { role: "user", text: "再说一遍" }, tools: [], route, maxTurns: 4, ...extra });

describe("what an earlier answer looked up", () => {
  test("goes back into the history as real tool calls and results, before the answer text", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage("还是 80%。"); }]);
    await run(route, {
      history: [
        { role: "user", text: "手机怎么样" },
        { role: "assistant", text: "电量 80%。", calls: [{ name: "get_phone", args: { phone: "生活机" }, result: '{"battery":80}', isError: false }] },
      ],
    });
    const call = seen.indexOf('"type":"toolCall"');
    const result = seen.indexOf('"role":"toolResult"');
    const answer = seen.indexOf("电量 80%。");
    expect(call).toBeGreaterThan(-1);
    // The order a provider wants: the call, what it answered, then what was said.
    expect(call).toBeLessThan(result);
    expect(result).toBeLessThan(answer);
    expect(seen).toContain('"name":"get_phone"');
    expect(seen).toContain("battery");
  });

  test("an earlier answer without any is just its text", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage("好"); }]);
    await run(route, { history: [{ role: "user", text: "你好" }, { role: "assistant", text: "你好！" }] });
    expect(seen).not.toContain("toolCall");
    expect(seen).not.toContain("toolResult");
  });

  test("a run reports what each tool was asked and answered, cut short, to be kept with the answer", async () => {
    const { core, route } = faux();
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("get_phone", { phone: "x" }), fauxToolCall("big", { text: "y".repeat(500) })], { stopReason: "toolUse" }),
      fauxAssistantMessage("好"),
    ]);
    const r = await run(route, { tools: [tool("get_phone", { battery: 80 }), tool("big", "z".repeat(2000))] });
    expect(r.log).toHaveLength(2);
    expect(r.log[0]).toEqual({ name: "get_phone", args: { phone: "x" }, result: '{"battery":80}', isError: false });
    // Arguments too long to keep whole are not kept; a long answer is cut.
    expect(r.log[1].args).toEqual({});
    expect(r.log[1].result.length).toBe(801);
    expect(r.log[1].result.endsWith("…")).toBe(true);
  });
});
