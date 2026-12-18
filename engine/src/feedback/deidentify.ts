import { createHash } from "node:crypto";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";

/**
 * 去标识管道（引擎接口契约 §4.4、P2-10）：离开端侧的内容不能带个人信息。
 *
 * 两条原则：
 * 1. **按规则替换，不靠过滤**：手机号、身份证、邮箱、订单号、地址、账号名逐类换成标记；
 *    姓名没有可靠格式，只在调用方给出名单时替换（名单来自账号资料，不靠猜）。
 * 2. **替换后过一遍残留检查**：没盖住就拒绝上传（`PiiResidualError`），不做「尽力而为」。
 */

export type PiiCategory = "phone" | "id_card" | "email" | "order" | "address" | "handle" | "name";

export type RedactionHits = Record<PiiCategory, number>;

interface Rule {
  category: Exclude<PiiCategory, "name">;
  pattern: RegExp;
  label: string;
}

/**
 * 顺序有讲究：邮箱先于账号名（邮箱里有 @），身份证先于订单号（18 位会被订单号规则吃掉），
 * 手机号先于订单号（11 位不重叠，但先匹配能给出更准确的类别）。
 */
const RULES: readonly Rule[] = [
  { category: "email", pattern: /[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, label: "[邮箱]" },
  { category: "id_card", pattern: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, label: "[身份证]" },
  { category: "phone", pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/g, label: "[手机号]" },
  // 前后不能是字母数字：否则会把 sha256 里的一段数字当成订单号（真机轨迹里就这么误报过）
  { category: "order", pattern: /(?<![0-9A-Za-z])\d{16,20}(?![0-9A-Za-z])/g, label: "[订单号]" },
  {
    category: "address",
    // 省/市 + 区/县 + 路/街/道 + 门牌：只认这种组合，避免把普通文字当地址
    pattern: /(?:[一-龥]{2,8}(?:省|市))?[一-龥]{2,8}(?:区|县)[一-龥A-Za-z0-9]{2,20}(?:路|街|道)[一-龥A-Za-z0-9]{0,10}(?:号|弄)?/g,
    label: "[地址]",
  },
  { category: "handle", pattern: /(?<![A-Za-z0-9_.])@[A-Za-z0-9_一-龥]{2,20}/g, label: "[账号]" },
];

const EMPTY_HITS = (): RedactionHits => ({ phone: 0, id_card: 0, email: 0, order: 0, address: 0, handle: 0, name: 0 });

function addHits(into: RedactionHits, add: RedactionHits): void {
  for (const k of Object.keys(add) as PiiCategory[]) into[k] += add[k];
}

const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0;

/** 替换一类个人信息，返回替换后的文本与命中次数。 */
export function redactText(text: string, names: readonly string[] = []): { text: string; hits: RedactionHits } {
  let out = text;
  const hits = EMPTY_HITS();
  for (const rule of RULES) {
    const n = count(out, rule.pattern);
    if (n > 0) {
      hits[rule.category] += n;
      out = out.replace(rule.pattern, rule.label);
    }
  }
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed.length < 2) continue;
    const re = new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    const n = count(out, re);
    if (n > 0) {
      hits.name += n;
      out = out.replace(re, "[姓名]");
    }
  }
  return { text: out, hits };
}

/** 还有哪些类别的个人信息没被盖住。空数组表示干净。 */
export function residualPii(text: string): PiiCategory[] {
  const found: PiiCategory[] = [];
  for (const rule of RULES) if (count(text, rule.pattern)) found.push(rule.category);
  return found;
}

export class PiiResidualError extends Error {
  readonly categories: readonly PiiCategory[];
  constructor(categories: readonly PiiCategory[]) {
    super(`去标识后仍有个人信息：${categories.join("、")}，拒绝上传`);
    this.name = "PiiResidualError";
    this.categories = categories;
  }
}

/** 结构字段：这些键里的字符串不是内容，替换会破坏轨迹（ID、哈希、枚举、包名）。 */
const STRUCTURAL = /^(event_id|run_id|.*_id|sha256|kind|type|schema_version|ts|at|device_id|package|activity|primitive|resource_id|class_name|model|role|source|trigger|mode|fingerprint|node_id|temp_page_id|version)$/;

function redactValue(value: unknown, key: string | null, names: readonly string[], hits: RedactionHits): unknown {
  if (typeof value === "string") {
    if (key !== null && STRUCTURAL.test(key)) return value;
    const r = redactText(value, names);
    addHits(hits, r.hits);
    return r.text;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, key, names, hits));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k, names, hits);
    return out;
  }
  return value;
}

export interface DeidentifyResult {
  events: AnyTrajectoryEvent[];
  report: { total: number; byCategory: RedactionHits };
}

/**
 * 对一次运行的轨迹做去标识：返回新的事件数组（不改传入的），并给出按类别的替换统计。
 * 姓名只在 `names` 给出时替换；替换后仍有残留则抛 `PiiResidualError`。
 */
export function deidentifyEvents(events: readonly AnyTrajectoryEvent[], opts: { names?: readonly string[] } = {}): DeidentifyResult {
  const names = opts.names ?? [];
  const hits = EMPTY_HITS();
  const out = events.map((e) => redactValue(e, null, names, hits) as AnyTrajectoryEvent);
  const total = Object.values(hits).reduce((a, b) => a + b, 0);
  // 无条件复查：即使一条都没替换，也要确认输出里没有个人信息
  const residual = residualPii(JSON.stringify(out));
  if (residual.length > 0) throw new PiiResidualError(residual);
  return { events: out, report: { total, byCategory: hits } };
}

/**
 * 身份字段出站前再处理一遍：去标识管道把 `*_id` 当结构字段跳过，账号 ID 与设备序列号要单独处理。
 * 账号作用域换成不可逆哈希；设备序列号不出现（传 null 给旧调用方，云包会直接删掉这个键）。
 */
export function scrubIdentity(events: readonly AnyTrajectoryEvent[]): AnyTrajectoryEvent[] {
  return events.map((e) => {
    const ev = e as unknown as { scope?: { kind?: string; account_id?: string }; device_id?: string | null };
    const scope = ev.scope;
    const nextScope =
      scope && scope.kind === "account" && typeof scope.account_id === "string"
        ? { ...scope, account_id: `acct-${createHash("sha256").update(scope.account_id).digest("hex").slice(0, 12)}` }
        : scope;
    return { ...e, ...(nextScope ? { scope: nextScope } : {}), device_id: null } as unknown as AnyTrajectoryEvent;
  });
}

/**
 * 剥掉截图与控件树引用：对外发送的包里只保留事件本身。
 * 人脸、聊天记录、收货地址都在图里，规则替换盖不住，只能整块拿掉。
 */
export function stripEvidence(events: readonly AnyTrajectoryEvent[]): AnyTrajectoryEvent[] {
  return events.map((e) => {
    if (e.type === "ObservationTaken") return { ...e, payload: { ...e.payload, frame: null, tree: null } };
    if (e.type === "ModelCalled") return { ...e, payload: { ...e.payload, input_refs: [] } };
    return e;
  });
}
