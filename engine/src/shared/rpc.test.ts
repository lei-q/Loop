import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PassThrough } from "node:stream";
import { RPC_ERRORS, RpcEndpoint, RpcError } from "./rpc.ts";

/**
 * 传输层（契约 §1.1）：分帧、关联、超时。
 * 用两条管道对接两个端点，模拟引擎与宿主各占一端。
 */
function pair(opts: { timeoutMs?: number } = {}) {
  const hostToEngine = new PassThrough();
  const engineToHost = new PassThrough();
  const engine = new RpcEndpoint(hostToEngine, engineToHost, opts);
  const host = new RpcEndpoint(engineToHost, hostToEngine, opts);
  return { engine, host, hostToEngine, engineToHost };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

describe("传输层：请求与应答", () => {
  test("宿主发请求，引擎回结果", async () => {
    const { engine, host } = pair();
    engine.on("run.start", (params) => ({ accepted: true, params }));
    const r = await host.request("run.start", { runId: "r1" });
    assert.deepEqual(r, { accepted: true, params: { runId: "r1" } });
  });

  test("反过来也行：引擎可以向宿主发请求（双向）", async () => {
    const { engine, host } = pair();
    host.on("device.observe", () => ({ package: "com.xingin.xhs" }));
    assert.deepEqual(await engine.request("device.observe", {}), { package: "com.xingin.xhs" });
  });

  test("处理器抛错：对端收到 RpcError，连接还在", async () => {
    const { engine, host } = pair();
    engine.on("boom", () => {
      throw new Error("坏了");
    });
    engine.on("ok", () => "fine");
    await assert.rejects(() => host.request("boom", {}), (e: unknown) => e instanceof RpcError && /坏了/.test(e.message));
    assert.equal(await host.request("ok", {}), "fine");
  });

  test("对端报错带上 data：拒绝的分类和细节能传回来", async () => {
    assert.equal(RPC_ERRORS.refused, -32010, "与宿主 engine_host.rs 的 RPC_REFUSED 保持一致");
    assert.notEqual(RPC_ERRORS.refused, RPC_ERRORS.timeout, "拒绝不能和超时共用一个码");
    const { engine, host } = pair();
    engine.on("device.observe", () => {
      throw new RpcError(RPC_ERRORS.refused, "你正在操作手机，这一步先没有做", { kind: "takeover", detail: "x" });
    });
    await assert.rejects(
      () => host.request("device.observe", {}),
      (e: unknown) =>
        e instanceof RpcError &&
        e.code === RPC_ERRORS.refused &&
        e.message === "你正在操作手机，这一步先没有做" &&
        (e.data as { kind?: string })?.kind === "takeover",
    );
  });

  test("没有注册的方法：methodNotFound，不是超时", async () => {
    const { host } = pair();
    await assert.rejects(() => host.request("nope", {}), (e: unknown) => e instanceof RpcError && e.code === RPC_ERRORS.methodNotFound);
  });

  test("通知不占 id，也不需要应答", async () => {
    const { engine, host } = pair();
    let got: unknown = null;
    engine.on("run.event", (p) => {
      got = p;
    });
    host.notify("run.event", { runId: "r1" });
    await settle();
    assert.deepEqual(got, { runId: "r1" });
  });

  test("处理器返回 undefined 时按 null 回，调用方不会挂死", async () => {
    const { engine, host } = pair();
    engine.on("void", () => undefined);
    assert.equal(await host.request("void", {}), null);
  });
});

describe("传输层：超时与坏输入", () => {
  test("对端不应答：按时限拒绝，不挂着", async () => {
    const { engine, host } = pair({ timeoutMs: 30 });
    engine.on("slow", () => new Promise(() => {}));
    const started = Date.now();
    await assert.rejects(() => host.request("slow", {}), (e: unknown) => e instanceof RpcError && e.code === RPC_ERRORS.timeout);
    assert.ok(Date.now() - started < 500, "超时后立刻返回");
  });

  test("超时后的迟到应答被丢掉，不串到下一个请求", async () => {
    let finish: ((v: unknown) => void) | null = null;
    const { engine, host } = pair({ timeoutMs: 20 });
    engine.on("slow", () => new Promise((r) => (finish = r)));
    engine.on("fast", () => "ok");
    await assert.rejects(() => host.request("slow", {}));
    finish!("迟到的结果");
    await settle();
    assert.equal(await host.request("fast", {}), "ok");
  });

  test("坏行不中断连接，交给 onMalformed 记录", async () => {
    const malformed: string[] = [];
    const hostToEngine = new PassThrough();
    const engineToHost = new PassThrough();
    const engine = new RpcEndpoint(hostToEngine, engineToHost, { onMalformed: (line) => malformed.push(line) });
    engine.on("ping", () => "pong");
    hostToEngine.write("这不是 JSON\n");
    hostToEngine.write("\n"); // 空行直接忽略
    const host = new RpcEndpoint(engineToHost, hostToEngine);
    assert.equal(await host.request("ping", {}), "pong");
    assert.deepEqual(malformed, ["这不是 JSON"]);
  });

  test("中文不被分块截断：多字节字符跨 chunk 也能解析", async () => {
    const hostToEngine = new PassThrough();
    const engineToHost = new PassThrough();
    const engine = new RpcEndpoint(hostToEngine, engineToHost);
    engine.on("echo", (p) => p);
    const host = new RpcEndpoint(engineToHost, hostToEngine);
    const p = host.request("echo", { text: "小红书搜索框" });
    const line = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo", params: { text: "小红书搜索框" } })}\n`;
    const bytes = Buffer.from(line, "utf8");
    // 故意切在一个汉字的中间
    hostToEngine.write(bytes.subarray(0, 40));
    hostToEngine.write(bytes.subarray(40));
    assert.deepEqual(await p, { text: "小红书搜索框" });
  });

  test("连接关闭：未完成的请求立刻以 closed 拒绝", async () => {
    const { engine, host } = pair();
    engine.on("slow", () => new Promise(() => {}));
    const p = host.request("slow", {});
    host.close();
    await assert.rejects(() => p, (e: unknown) => e instanceof RpcError && e.code === RPC_ERRORS.closed);
  });
});
