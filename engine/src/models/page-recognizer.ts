import type { PageKind } from "../shared/page-kind.ts";
import { firstJsonObject } from "./json.ts";
import type { ModelRouter } from "./router.ts";

/**
 * 页面识别（P1-10）：只在页面图匹配不上时调用一次，给陌生页面起个名字、定个类型。
 *
 * 它是「补充」，不是主路径：指纹与相似匹配负责绝大多数页面，识别只处理见过的结构但没登记过的页面。
 * 结果只作为**候选**写进知识库，不直接当知识用——一次模型判断不足以成为可信知识。
 */

export interface PageGuess {
  name: string;
  kind: PageKind;
  confident: boolean;
}

export const PAGE_RECOGNITION_PROMPT = `你在看一个陌生的手机页面。给你包名、activity 和页面上的文字，判断这是哪个页面。
只输出一个 JSON 对象：{"name":"页面名（不超过 10 字）","kind":"checkout|payment|compose|chat|search|none","confident":true|false}
kind 只在页面明显属于这几类时填，否则 none；看不出是什么页面就给 confident:false。`;

const KINDS = ["checkout", "payment", "compose", "chat", "search", "none"] as const;

export class PageRecognizer {
  private readonly router: ModelRouter;

  constructor(router: ModelRouter) {
    this.router = router;
  }

  async recognize(input: { package: string; activity: string; texts: readonly string[] }): Promise<PageGuess | null> {
    const text = `包名：${input.package}\nactivity：${input.activity}\n页面文字：${input.texts.slice(0, 30).join(" / ")}`;
    const res = await this.router.call("page_recognition", { system: PAGE_RECOGNITION_PROMPT, parts: [{ type: "text", text }] });
    if (!res.ok) return null;
    const json = firstJsonObject(res.text);
    if (!json) return null;
    try {
      const v = JSON.parse(json) as { name?: unknown; kind?: unknown; confident?: unknown };
      const name = typeof v.name === "string" ? v.name.trim() : "";
      if (name === "") return null;
      const raw = typeof v.kind === "string" && (KINDS as readonly string[]).includes(v.kind) ? v.kind : "none";
      return { name, kind: raw === "none" ? null : (raw as PageKind), confident: v.confident === true };
    } catch {
      return null;
    }
  }
}
