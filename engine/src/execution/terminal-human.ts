import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { AssistanceOutcome, HumanChannel } from "./assistance.ts";

export interface TerminalHumanOptions {
  input?: Readable;
  output?: Writable;
  /** 等待期间每隔多久做一次规则检测（每次检测都会观察一次屏幕，含截图）。 */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 取消信号：触发时结束等待，按取消处理。 */
  signal?: AbortSignal;
}

/**
 * 终端人工通道（开发期的宿主实现）：在终端里提示要人做什么，人处理完按回车继续，输入 c 回车取消。
 * 等待期间按间隔做规则检测，检测到已完成就自动继续；超时返回 timeout。
 */
export class TerminalHumanChannel implements HumanChannel {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly signal: AbortSignal | undefined;

  constructor(opts: TerminalHumanOptions = {}) {
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
    this.pollMs = opts.pollMs ?? 5000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.signal = opts.signal;
  }

  async notify(req: { runId: string; kind: "security" | "knowledge" | "clarify"; what: string; why: string; completionCondition: string }): Promise<string[]> {
    const title = req.kind === "clarify" ? "需要你决定" : req.kind === "security" ? "需要你处理一个关口" : "需要你示范一步";
    this.output.write(
      `\x07\n======== ${title}（运行 ${req.runId}）========\n` +
        `要做什么：${req.what}\n` +
        (req.why ? `原因：${req.why}\n` : "") +
        `完成标志：${req.completionCondition}\n` +
        `处理完按回车继续；输入 c 再回车取消。\n`,
    );
    return ["terminal"];
  }

  wait(check: () => Promise<boolean>, timeoutMs: number): Promise<{ outcome: AssistanceOutcome; detectedBy: "rule" | "user" }> {
    return new Promise((resolve) => {
      let done = false;
      const rl = createInterface({ input: this.input, terminal: false });
      const finish = (outcome: AssistanceOutcome, detectedBy: "rule" | "user") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        rl.close();
        const msg = { skipped: "已跳过。", completed: detectedBy === "rule" ? "检测到已完成，继续执行。" : "收到，继续执行。", cancelled: "已取消。", timeout: "等待超时。" }[outcome];
        this.output.write(`${msg}\n`);
        resolve({ outcome, detectedBy });
      };
      rl.on("line", (line) => {
        if (/^(c|cancel|取消|不需要)$/i.test(line.trim())) finish("cancelled", "user");
        else if (/^(|done|好了|继续)$/i.test(line.trim())) finish("completed", "user");
      });
      rl.on("close", () => finish("cancelled", "user"));
      const timer = setTimeout(() => finish("timeout", "rule"), timeoutMs);
      if (this.signal?.aborted) finish("cancelled", "user");
      this.signal?.addEventListener("abort", () => finish("cancelled", "user"), { once: true });
      // 规则检测：间隔观察屏幕，满足完成标志就自动继续
      void (async () => {
        while (!done) {
          await this.sleep(this.pollMs);
          if (done) break;
          try {
            if (await check()) finish("completed", "rule");
          } catch {
            // 观察失败不影响等待，下一轮再试
          }
        }
      })();
    });
  }
}
