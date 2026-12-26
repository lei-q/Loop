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
  test("模型接续失败也保留两次独立写入的回执和实际调用次数", async () => {
    const { core, route } = faux();
    const writes: number[] = [];
    const write = (record: number) => fauxAssistantMessage([fauxToolCall("write", {record})], {stopReason:"toolUse"});
    const fail = () => fauxAssistantMessage("", {stopReason:"error",errorMessage:"429 rate limit"});
    core.setResponses([write(1), fail(), write(2), fail(), fail()]);
    const result = await run(route, {maxTurns:8,retryBaseMs:0,tools:[{
      ...tool("write",null),execute:async ({record}) => {
        writes.push(record);
        return {id:record};
      },
    }]});
    expect(writes).toEqual([1,2]);
    expect(result.turns).toBe(5);
    expect(result.incomplete).toBe("provider");
    expect(result.log.map(item => JSON.parse(item.result).id)).toEqual([1,2]);
    expect(result.text).toContain("回执");
  });
  test("连续三次同参读取无新证据会收到纠偏，返回值更新则保留正常查询", async () => {
    for (const changed of [false,true]) {
      const {core,route} = faux();
      let hint = false;
      let reads = 0;
      const lookup = {...tool("lookup",null),independentRead:true,execute:async()=>({count:changed ? ++reads : 1})};
      const call = () => fauxAssistantMessage([fauxToolCall("lookup",{})],{stopReason:"toolUse"});
      core.setResponses([call(),call(),call(),ctx=>{
        hint = JSON.stringify(ctx.messages).includes("相同查询");
        return fauxAssistantMessage("已核对");
      }]);
      await run(route,{maxTurns:6, tools:[lookup],isReadOnly:()=>true});
      expect(hint).toBe(!changed);
    }
  });

  test("独立查询同批并行，混有写入的批次严格按顺序执行", async () => {
    for (const write of [false,true]) {
      const {core,route} = faux();
      const order:string[] = [];
      const make = (name:string, independentRead:boolean) => ({...tool(name,{}),independentRead, execute:async()=>{
        order.push(name);
        if(name === "read") await Bun.sleep(15);
        order.push(name+"-done");
        return {ok:true};
      }});
      core.setResponses([fauxAssistantMessage([fauxToolCall("read",{}),fauxToolCall("next",{})],{stopReason:"toolUse"}),fauxAssistantMessage("完成")]);
      await run(route,{tools:[make("read",true),make("next",!write)]});
      expect(order).toEqual(write ? ["read","read-done","next","next-done"] : ["read","next","next-done","read-done"]);
    }
  });
  test("外部写入回执超时后只允许核对，拒绝重发", async () => {
    const {core,route} = faux();
    let writes = 0;
    const send = () => fauxAssistantMessage([fauxToolCall("write", {record:1})], {stopReason:"toolUse"});
    core.setResponses([send(),send(),fauxAssistantMessage("待核对")]);
    const result = await run(route, {tools:[{...tool("write",null),raw:true,execute:async()=>{
      writes++;
      throw new Error("response timed out after dispatch");
    }}]});
    expect(writes).toBe(1);
    expect(result.tools.map(t=>t.outcome)).toEqual(["unknown","not_executed"]);
  });

  test("脚本回执未知时增加超时参数不构成新操作", async () => {
    const { core, route } = faux();
    const calls: unknown[] = [];
    const command = "append-report";
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("shell", {command})], {stopReason:"toolUse"}),
      fauxAssistantMessage([fauxToolCall("shell", {command,timeoutSec:60})], {stopReason:"toolUse"}),
      fauxAssistantMessage("先核对"),
    ]);
    const result = await run(route, {tools:[{...tool("shell",null),execute:async args => {
      calls.push(args);
      return {timedOut:true};
    }}]});
    expect(calls).toHaveLength(1);
    expect(result.tools.map(t=>t.outcome)).toEqual(["unknown","not_executed"]);
  });

  test("服务重试进入末轮后禁止写入", async () => {
    const {core,route} = faux();
    let writes = 0;
    core.setResponses([fauxAssistantMessage("",{stopReason:"error",errorMessage:"503 overloaded"}),
      fauxAssistantMessage([fauxToolCall("write",{})],{stopReason:"toolUse"})]);
    const result = await run(route, {maxTurns:2,retryBaseMs:0,tools:[{...tool("write",null),execute:async()=>++writes}]});
    expect(writes).toBe(0);
    expect(result.incomplete).toBe("turn_limit");
  });
  test("上下文超限时压缩旧历史并保留本轮证据，业务失败进入错误标记", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("lookup", {})], {stopReason:"toolUse"}),
      fauxAssistantMessage("", {stopReason:"error", errorMessage:"400 context_length_exceeded"}),
      ctx => { seen = JSON.stringify(ctx.messages); return fauxAssistantMessage("读取失败"); },
    ]);
    const result = await run(route, {
      tools:[tool("lookup", {error:"设备服务不可用"})],
      history:[{role:"user",text:"旧资料".repeat(8000)}, {role:"assistant",text:"已读"}],
    });
    expect(result.log[0].isError).toBe(true);
    expect(seen).toContain("设备服务不可用");
    expect(seen).toContain("再说一遍");
    expect(seen.length).toBeLessThan(12000);
  });
  test("最后一轮只能总结已有结果，不能把中途说明或截断正文当答复", async () => {
    const { core, route } = faux();
    const lookup = tool("lookup", { count: 5 });
    const request = fauxAssistantMessage([{ type: "text", text: "我先查一下" }, fauxToolCall("lookup", {})], { stopReason: "toolUse" });
    core.setResponses([request, request]);
    const result = await run(route, { tools: [lookup], maxTurns: 2 });
    expect(result.text).toContain("上限");
    expect(result.log.filter(t => !t.isError)).toHaveLength(1);
    core.setResponses([
      fauxAssistantMessage("共有 5 条，分别是第", {stopReason:"length"}),
      fauxAssistantMessage("共五条，已全部核对。"),
    ]);
    expect((await run(route)).text).toBe("共五条，已全部核对。");
  });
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
