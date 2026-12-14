import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { TerminalHumanChannel } from "./terminal-human.ts";

function channel(pollMs = 5) {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = "";
  output.on("data", (d) => (printed += String(d)));
  return { ch: new TerminalHumanChannel({ input, output, pollMs }), input, printed: () => printed };
}

const req = { runId: "r1", kind: "security" as const, what: "把输入法切换为 ADBKeyBoard", why: "中文无法输入", completionCondition: "画面离开当前关口" };

describe("终端人工通道", () => {
  test("通知写明要做什么、原因、完成标志和操作方法", async () => {
    const c = channel();
    assert.deepEqual(await c.ch.notify(req), ["terminal"]);
    for (const s of ["把输入法切换为 ADBKeyBoard", "中文无法输入", "画面离开当前关口", "按回车继续"]) assert.ok(c.printed().includes(s), s);
  });

  test("人按回车：完成，由人确认", async () => {
    const c = channel(1000);
    const p = c.ch.wait(async () => false, 10_000);
    c.input.write("\n");
    assert.deepEqual(await p, { outcome: "completed", detectedBy: "user" });
  });

  test("输入 c：取消", async () => {
    const c = channel(1000);
    const p = c.ch.wait(async () => false, 10_000);
    c.input.write("c\n");
    assert.deepEqual(await p, { outcome: "cancelled", detectedBy: "user" });
  });

  test("规则检测到已完成：不用按回车也会继续", async () => {
    const c = channel(5);
    let n = 0;
    assert.deepEqual(await c.ch.wait(async () => ++n >= 3, 10_000), { outcome: "completed", detectedBy: "rule" });
  });

  test("超时；观察出错不影响等待", async () => {
    const c = channel(5);
    const r = await c.ch.wait(async () => {
      throw new Error("adb 断开");
    }, 50);
    assert.deepEqual(r, { outcome: "timeout", detectedBy: "rule" });
  });

  test("输入流结束（非交互环境）：按取消处理，不会一直挂着", async () => {
    const c = channel(1000);
    const p = c.ch.wait(async () => false, 10_000);
    c.input.end();
    assert.equal((await p).outcome, "cancelled");
  });
});

describe("终端人工通道的取消信号", () => {
  test("Ctrl-C（取消信号）结束等待，按取消处理", async () => {
    const { PassThrough } = await import("node:stream");
    const ac = new AbortController();
    const ch = new TerminalHumanChannel({ input: new PassThrough(), output: new PassThrough(), pollMs: 1000, signal: ac.signal });
    const p = ch.wait(async () => false, 10_000);
    ac.abort();
    assert.deepEqual(await p, { outcome: "cancelled", detectedBy: "user" });
  });
});
