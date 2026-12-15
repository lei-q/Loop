import type { BlobReader } from "../evolution/abstraction.ts";
import type { Attribution, FailureReviewer } from "../evolution/attribution.ts";
import type { AnyTrajectoryEvent, FailureTag } from "../trajectory/events.ts";
import type { Part } from "./client.ts";
import { firstJsonObject } from "./json.ts";
import { isCaptureScreen } from "../shared/screen-privacy.ts";
import type { ModelRouter } from "./router.ts";

/**
 * 失败归因的模型复核（judging 角色）：读整理好的轨迹时间线和最后一刻的截图，
 * 按《失败主因抽样标注方案》4.2 的判定顺序给出主标签、根因步和理由。
 */
export const ATTRIBUTION_PROMPT = `你是手机操作助手的“失败归因”复核员。一次任务失败了，你要找出失败的根因。

只标“根因步”：第一个导致任务无法挽回的错误。后面的连锁错误不算。

按顺序问下面的问题，第一个回答“是”的就是主标签（输出英文标签名）：
1. 失败来自设备或服务环境（风控验证码页、网络、登录过期、app 崩溃、设备锁屏或黑屏、adb 断开、输入法不对、模型服务出错或输出被截断）？ → environment
2. 任务本身需要 GUI 之外的能力（看懂视频、写文案、处理图片）并在这一步卡住？ → capability_gap（系统某项功能做不好、点不进去、没处理权限，都不算这一类）
3. 对当前画面的理解错了（认错页面、没看到控件、读错文字、把占位提示当成内容）？ → perception
4. 决策是对的，但动作没执行到位（点击没生效、滑动没反应、弹窗打断、点得太早、拿不到可操作的控件）？ → execution_fault
5. 误以为已经成功或误以为失败？ → judge_error
6. 不知道该把任务拆成哪些步骤，或步骤顺序、子目标定义错了？ → task_gap
7. 知道要做什么，但找不到功能入口？ → app_gap
8. 到了正确页面，但不会应对页面上的具体分支？ → page_gap
9. 以上都不是 → other（在 reason 里写明）

容易混淆：入口在画面上清清楚楚却说没找到，算 perception；入口藏在二级菜单里不知道去找，算 app_gap。坐标给错算 perception，坐标对但点击没生效算 execution_fault。在截图上认出了目标、但这一屏没有元素列表或报的元素编号不存在（定位通道缺失），算 execution_fault。
前面的问题已经回答“是”时，judge_error 只能做 secondary。每屏都看对了、只是没把列表数全（只数了最后一屏），算 judge_error，secondary 填 page_gap；读错了某个数字或状态的含义，算 perception。一次尝试失败、重试也没成功时，root_seq 填第一次失败的那一步。root_seq 填做出错误决定的那一步（模型决策），不填执行动作的那一步。
如果确实还有一个独立原因，可以给 secondary；没有就填 null。

只输出一个 JSON 对象：{"primary":"标签","secondary":"标签或null","root_seq":根因步的序号或null,"reason":"简短说明根因"}`;

const TAGS: readonly FailureTag[] = ["task_gap", "app_gap", "page_gap", "perception", "execution_fault", "judge_error", "environment", "guard_leak", "capability_gap", "other"];
const MAX_LINES = 120;

export class ModelFailureReviewer implements FailureReviewer {
  private readonly router: ModelRouter;
  private readonly blobs: (runId: string) => BlobReader;

  constructor(router: ModelRouter, blobs: (runId: string) => BlobReader) {
    this.router = router;
    this.blobs = blobs;
  }

  async review(runId: string, events: readonly AnyTrajectoryEvent[]): Promise<Omit<Attribution, "by"> | { unavailable: string }> {
    if (events.some((e) => e.type === "ObservationTaken" && isCaptureScreen(e.payload))) {
      return { unavailable: "运行中出现扫码或相机页，已停止外发归因" };
    }
    const parts: Part[] = [{ type: "text", text: timeline(events) }];
    const frame = [...events].reverse().find((e) => e.type === "ObservationTaken" && e.payload.frame);
    const png = frame && frame.type === "ObservationTaken" && frame.payload.frame && this.router.canSeeScreens("judging") ? this.blobs(runId)(frame.payload.frame) : null;
    if (png) parts.push({ type: "image", data: png, mimeType: "image/png" });
    for (let i = 0; i < 2; i++) {
      const res = await this.router.call("judging", { system: ATTRIBUTION_PROMPT, parts });
      if (!res.ok) return { unavailable: `复核模型调用失败：${res.error}` };
      const obj = firstJsonObject(res.text);
      if (!obj) continue;
      try {
        const v = JSON.parse(obj) as { primary?: unknown; secondary?: unknown; root_seq?: unknown; reason?: unknown };
        if (!TAGS.includes(v.primary as FailureTag)) continue;
        return {
          primary: v.primary as FailureTag,
          secondary: TAGS.includes(v.secondary as FailureTag) ? (v.secondary as FailureTag) : null,
          rootSeq: typeof v.root_seq === "number" ? v.root_seq : null,
          reason: String(v.reason ?? ""),
        };
      } catch {
        continue;
      }
    }
    return { unavailable: "复核输出两次都无法解析" };
  }
}

/** 把轨迹整理成带序号的时间线（序号即事件 seq，用来指出根因步）。 */
export function timeline(events: readonly AnyTrajectoryEvent[]): string {
  const started = events.find((e) => e.type === "RunStarted");
  const lines: string[] = [`任务：${started && started.type === "RunStarted" ? started.payload.task_text : "未知"}`, "", "时间线（方括号里是序号）："];
  const reqs = new Map<string, string>();
  let screen = "";
  for (const e of events) {
    const at = `[${e.seq}]`;
    switch (e.type) {
      case "SubgoalStarted":
        lines.push(`${at} 子目标开始：${e.payload.description}（完成标志：${e.payload.acceptance_rules.join("；")}）`);
        break;
      case "SubgoalAccepted":
        lines.push(`${at} 子目标通过`);
        break;
      case "SubgoalFailed":
        lines.push(`${at} 子目标失败 ${JSON.stringify(e.payload.rule_results)}`);
        break;
      case "ModelCalled":
        // 模型那一步只有截图、没有元素列表时要说出来：它报的元素编号对不上，往往就是这个原因
        lines.push(`${at} 模型决策${/元素 0 个/.test(e.payload.input_summary) ? "（这一屏没有拿到元素列表，只有截图）" : ""}：${e.payload.output.replace(/\s+/g, " ").slice(0, 220)}`);
        break;
      case "ActionRequested": {
        const t = e.payload.target;
        const what = t ? (t.text ?? t.content_desc ?? t.label ?? (t.bounds ? `坐标 ${t.bounds.join(",")}` : "")) : "";
        const text = typeof e.payload.args["text"] === "string" ? `「${e.payload.args["text"]}」` : "";
        const a = e.payload.args;
        const coords =
          e.payload.primitive === "act.swipe" ? ` 从(${a["x1"]},${a["y1"]})到(${a["x2"]},${a["y2"]})` : a["x"] !== undefined && a["y"] !== undefined ? ` 坐标(${a["x"]},${a["y"]})` : "";
        const desc = [e.payload.primitive, `${what}${text}`].filter(Boolean).join(" ") + coords;
        reqs.set(e.event_id, desc);
        lines.push(`${at} 动作：${desc}`);
        break;
      }
      case "GuardDecided":
        if (e.payload.verdict !== "allow") lines.push(`${at} 守卫：${e.payload.verdict}（${e.payload.matched_rules.join(",")}）`);
        break;
      case "ActionExecuted":
        lines.push(`${at} 执行：${e.payload.ok ? "成功" : `失败（${e.payload.error ?? ""}）`}，画面${e.payload.screen_changed ? "有" : "没有"}变化`);
        break;
      case "ObservationTaken": {
        const s = e.payload.screen ? `${e.payload.screen.width}x${e.payload.screen.height}` : "";
        if (s && s !== screen) lines.push(`${at} 屏幕尺寸：${s} 像素`);
        if (s) screen = s;
        break;
      }
      case "Escalated":
        lines.push(`${at} 升级：${e.payload.step}，${e.payload.reason}`);
        break;
      case "NavigationFallback":
        lines.push(`${at} 导航回退第 ${e.payload.level} 级：${e.payload.ok ? "到达" : "没到"}`);
        break;
      case "AssistanceRequested":
        lines.push(`${at} 请人协助（${e.payload.kind}）：${e.payload.what}`);
        break;
      case "AssistanceResolved":
        lines.push(`${at} 协助结果：${e.payload.outcome}`);
        break;
      case "RunFinished":
        lines.push(`${at} 运行结束：${e.payload.outcome}`);
        break;
      default:
        break;
    }
  }
  if (lines.length > MAX_LINES) return [...lines.slice(0, 3), "…（前面省略）", ...lines.slice(-MAX_LINES)].join("\n");
  return lines.join("\n");
}
