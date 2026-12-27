/**
 * 引擎 ↔ 宿主协议 schema（契约 §1–§3、P2-0）。
 *
 * 只做「形状校验」：必填字段在不在、类型对不对、取值在不在枚举里。
 * **未知字段一律忽略**——契约 §3.2 要求前向兼容，宿主加字段不能把引擎搞崩。
 * 跨字段规则（例如 blocked 与 error 不能同时出现）写成 check 函数。
 */

export const PROTOCOL_VERSION = "1" as const;

const WAIT_KINDS = ["text", "id", "package", "activity", "input_focused", "list_updated", "stable"] as const;
export interface WaitCondition {
  kind: (typeof WAIT_KINDS)[number];
  value?: string;
  gone?: boolean;
}

export function validWait(condition: unknown, timeoutMs: unknown): condition is WaitCondition {
  if (!condition || typeof condition !== "object" || !Number.isSafeInteger(timeoutMs) || Number(timeoutMs) < 1 || Number(timeoutMs) > 10_000) return false;
  const c = condition as WaitCondition;
  if (!WAIT_KINDS.includes(c.kind) || Object.keys(c).some((k) => !["kind", "value", "gone"].includes(k))) return false;
  if (c.gone !== undefined && (typeof c.gone !== "boolean" || !["text", "id"].includes(c.kind))) return false;
  if (["text", "id", "package", "activity"].includes(c.kind)) {
    return typeof c.value === "string" && c.value.trim().length > 0 && Buffer.byteLength(c.value) <= 512;
  }
  return c.value === undefined;
}

export interface Locator {
  text?: string;
  resource_id?: string;
  content_desc?: string;
}

export function validLocator(value: unknown): value is Locator {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  return fields.length > 0 && fields.every(([key, v]) =>
    ["text", "content_desc", "resource_id"].includes(key) && typeof v === "string" && !!v.trim() && v.length <= 512);
}

export type Type =
  | { kind: "string"; enum?: readonly string[] }
  | { kind: "number" }
  | { kind: "boolean" }
  | { kind: "null" }
  | { kind: "array"; items: Type }
  | { kind: "object"; fields: Fields }
  | { kind: "union"; of: readonly Type[] }
  | { kind: "any" };

export interface Fields {
  [name: string]: { type: Type; optional?: boolean };
}

export interface MessageSchema {
  /** 协议里的方法名或事件名。 */
  name: string;
  /** 谁发、发给谁；写进文档，也便于测试分组。 */
  direction: "host->engine" | "engine->host";
  fields: Fields;
  /** 跨字段规则：返回错误描述，null 表示通过。 */
  check?: (value: Record<string, unknown>) => string | null;
}

export type Validation = { ok: true } | { ok: false; errors: string[] };

const S = (enumValues?: readonly string[]): Type => (enumValues ? { kind: "string", enum: enumValues } : { kind: "string" });
const N: Type = { kind: "number" };
const B: Type = { kind: "boolean" };
const NULL: Type = { kind: "null" };
const ANY: Type = { kind: "any" };
const arr = (items: Type): Type => ({ kind: "array", items });
const obj = (fields: Fields): Type => ({ kind: "object", fields });
const nullable = (of: Type): Type => ({ kind: "union", of: [of, NULL] });

function checkType(type: Type, value: unknown, path: string, errors: string[]): void {
  switch (type.kind) {
    case "any":
      return;
    case "null":
      if (value !== null) errors.push(`${path}: 应为 null`);
      return;
    case "string":
      if (typeof value !== "string") return void errors.push(`${path}: 应为字符串`);
      if (type.enum && !type.enum.includes(value)) errors.push(`${path}: 取值不在允许范围（${type.enum.join("|")}），实际 ${value}`);
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`${path}: 应为数字`);
      return;
    case "boolean":
      if (typeof value !== "boolean") errors.push(`${path}: 应为布尔值`);
      return;
    case "array":
      if (!Array.isArray(value)) return void errors.push(`${path}: 应为数组`);
      value.forEach((v, i) => checkType(type.items, v, `${path}[${i}]`, errors));
      return;
    case "union":
      for (const of of type.of) {
        const local: string[] = [];
        checkType(of, value, path, local);
        if (local.length === 0) return;
      }
      errors.push(`${path}: 不符合联合类型中的任何一种`);
      return;
    case "object":
      checkFields(type.fields, value, path, errors);
      return;
  }
}

function checkFields(fields: Fields, value: unknown, path: string, errors: string[]): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${path}: 应为对象`);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const [name, spec] of Object.entries(fields)) {
    const here = path === "" ? name : `${path}.${name}`;
    if (!(name in record)) {
      if (!spec.optional) errors.push(`${here}: 缺少必填字段`);
      continue;
    }
    checkType(spec.type, record[name], here, errors);
  }
  // 其余字段一律忽略：前向兼容（契约 §3.2）
}

/** 校验一条消息。未知字段不报错。 */
export function validate(schema: MessageSchema, value: unknown): Validation {
  const errors: string[] = [];
  checkFields(schema.fields, value, "", errors);
  if (errors.length === 0 && schema.check) {
    const problem = schema.check(value as Record<string, unknown>);
    if (problem) errors.push(problem);
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

// ---------------------------------------------------------------------------
// 消息定义（契约 §1–§3）
// ---------------------------------------------------------------------------

const SCOPE: Type = obj({
  kind: { type: S(["account", "user"]) },
  account_id: { type: S(), optional: true },
});

/** 宿主 → 引擎：握手与运行请求。 */
export const HOST_TO_ENGINE: readonly MessageSchema[] = [
  {
    name: "engine.hello",
    direction: "host->engine",
    fields: {
      protocolVersion: { type: S([PROTOCOL_VERSION]) },
      hostVersion: { type: S() },
      deviceIds: { type: arr(S()) },
      scope: { type: SCOPE, optional: true },
      primitiveManifest: { type: arr(S()) },
      safetyFloor: {
        type: obj({
          commitWords: { type: arr(S()) },
          humanOnlyKinds: { type: arr(S()) },
          taintedPolicy: { type: B },
        }),
      },
      modelRoutes: { type: ANY },
      dataDir: { type: S() },
    },
  },
  {
    name: "run.start",
    direction: "host->engine",
    fields: {
      runId: { type: S() },
      deviceId: { type: S() },
      accountId: { type: S(), optional: true },
      scope: { type: SCOPE },
      taskText: { type: S() },
      errandId: { type: S(), optional: true },
      // 宿主已确定的目标包名（含从前台解析的应用），不能从命中的经验反推。
      targetApp: { type: S(), optional: true },
      appEnvironment: { type: obj({ version: { type: S() }, locale: { type: S() } }), optional: true },
      brief: { type: ANY, optional: true },
      readOnly: { type: B, optional: true },
      origin: { type: S(["chat", "card", "job", "revalidation", "shadow"]) },
      budget: {
        type: obj({ maxSteps: { type: N, optional: true }, maxCostCny: { type: N, optional: true }, maxMinutes: { type: N, optional: true } }),
      },
      playbookId: { type: nullable(S()), optional: true },
      trialSkillId: { type: S(), optional: true },
      manualTrialVersion: { type: S(), optional: true },
      pendingActionId: { type: nullable(S()), optional: true },
      demonstrationRunId: { type: nullable(S()), optional: true },
    },
  },
  { name: "memory.reflectPending", direction: "host->engine", fields: {
    account:{type:S()}, durable:{type:B,optional:true}, ack:{type:S(),optional:true},
  } },
  { name: "run.stop", direction: "host->engine", fields: { runId: { type: S() }, reason: { type: S() } } },
  {
    name: "android.plan", direction: "host->engine",
    fields: { app: { type: S() }, activity: { type: S() }, treeXml: { type: S() },
      screen: { type: obj({ width: { type: N }, height: { type: N } }) },
      operation: { type: S(["scroll", "search", "input", "enter", "category", "explore_search"]) },
      category: { type: S(["综合", "视频", "用户", "直播"]), optional: true },
      bounds: { type: arr(N), optional: true }, direction: { type: S(["left", "right", "up", "down"]), optional: true },
      keyword: { type: S(), optional: true } },
  },
  { name: "run.resume", direction: "host->engine", fields: { runId: { type: S() } } },
  { name: "pending.confirm", direction: "host->engine", fields: { pendingActionId: { type: S() }, editedText: { type: S(), optional: true } } },
  { name: "pending.reject", direction: "host->engine", fields: { pendingActionId: { type: S() } } },
  {
    name: "assistance.answer",
    direction: "host->engine",
    fields: { runId: { type: S() }, requestId: { type: S() }, answer: { type: S(["done", "skip", "cancel"]) } },
  },
  {
    name: "knowledge.demonstrateSearch", direction: "host->engine",
    fields: { app: { type: S(["com.xingin.xhs", "com.ss.android.ugc.aweme"]) }, version: { type: S() }, locale: { type: S() },
      exploration: { type: B, optional: true },
      from: { type: obj({ activity: { type: S() }, treeXml: { type: S() } }) },
      to: { type: obj({ activity: { type: S() }, treeXml: { type: S() } }) } },
  },
  {
    name: "knowledge.inventory", direction: "host->engine",
    fields: { app: { type: S() }, version: { type: S() }, locale: { type: S() } },
  },
  {
    // 宿主在空闲窗口来问：现在有哪些流程该重验（契约 §4.2、v1.2）
    name: "knowledge.revalidation_queue",
    direction: "host->engine",
    fields: { limit: { type: N, optional: true }, staleDays: { type: N, optional: true }, skillTrials: { type: B, optional: true }, localTrials: { type: B, optional: true } },
  },
  {
    // 宿主在空闲窗口让引擎整理技能库（P3）：dryRun 只算计划；间隔与状态由引擎侧的 curator 管。
    // merge=true 时在同一进程里再跑一次 LLM 合并建议 pass（只出报告，不改技能库；默认关闭）。
    name: "skills.curator",
    direction: "host->engine",
    fields: { dryRun: { type: B }, merge: { type: B, optional: true } },
  },
  {
    // 宿主在空闲窗口让引擎研究未处理过的失败运行（P4）：默认 24 小时间隔；dryRun 不落盘
    name: "evolution.research",
    direction: "host->engine",
    fields: { limit: { type: N }, dryRun: { type: B } },
  },
  {
    // 宿主在空闲窗口触发一次进化周期（12-15 计划 Task 5/7）：dryRun 只算不写；rebuild 重建分析账本；force 跳过 24 小时间隔门控
    name: "evolution.cycle",
    direction: "host->engine",
    fields: { dryRun: { type: B }, rebuild: { type: B, optional: true }, maxRuns: { type: N, optional: true }, force: { type: B, optional: true } },
  },
  {
    name: "feedback.diagnostic", direction: "host->engine",
    fields: { op:{type:S(["list","preview","submit","history","withdraw"])}, app:{type:S()}, origin:{type:S()},
      key:{type:S(),optional:true}, digest:{type:S(),optional:true}, training:{type:B,optional:true},
      previewedAt:{type:N,optional:true}, id:{type:S(),optional:true} },
  },
  {
    name: "feedback.eraseRequest", direction: "host->engine",
    fields: { origin: { type: S() }, throughMs: { type: N } },
  },
  {
    name: "feedback.sync", direction: "host->engine",
    fields: { mode: { type: S(["aggregate", "samples", "receive"]) }, sinceMs: { type:N }, port: {type:N},
      origin: { type: S(), optional: true }, releaseKeys: { type: ANY, optional: true } },
  },
  { name: "feedback.http.result", direction: "host->engine", fields: {ok:{type:B}, data:{type:ANY,optional:true}} },
];

const OBSERVATION_FIELDS: Fields = {
  windowId: { type: N, optional: true },
  stream: { type: obj({ frameAtMs: { type: N }, skewMs: { type: N } }), optional: true },
  at: { type: S() },
  package: { type: S() },
  activity: { type: S() },
  treeXml: { type: nullable(S()) },
  treeError: { type: nullable(S()) },
  pngB64: { type: nullable(S()) },
  screenError: { type: nullable(S()) },
  screen: { type: obj({ width: { type: N }, height: { type: N } }) },
  // 设备环境条件（如 input_method），引擎据此自动检测人是否已处理完关口（v1.1 补）
  environment: { type: ANY, optional: true },
  timings: { type: obj({ screencapMs: { type: N }, dumpMs: { type: N }, foregroundMs: { type: N }, totalMs: { type: N } }) },
};

/** 引擎 → 宿主：握手应答、设备原语请求与结果、运行事件。 */
export const ENGINE_TO_HOST: readonly MessageSchema[] = [
  {
    name: "engine.hello.reply",
    direction: "engine->host",
    fields: { kernelVersion: { type: S() }, capabilities: { type: arr(S()) }, schemaVersion: { type: N } },
  },
  {
    name: "device.observe",
    direction: "engine->host",
    fields: { deviceId: { type: S() }, mode: { type: S(["both", "tree", "screen"]) }, settleMs: { type: N, optional: true }, maxWidth: { type: N, optional: true } },
  },
  {
    name: "device.observe.result",
    direction: "host->engine",
    fields: OBSERVATION_FIELDS,
  },
  {
    name: "device.waitUntil",
    direction: "engine->host",
    fields: {
      deviceId: { type: S() }, runId: { type: S() }, timeoutMs: { type: N },
      returnFrame: { type: B, optional: true },
      condition: { type: obj({ kind: { type: S(WAIT_KINDS) }, value: { type: S(), optional: true }, gone: { type: B, optional: true } }) },
    },
    check: (v) => validWait(v["condition"], v["timeoutMs"]) ? null : "等待条件或时限无效",
  },
  {
    name: "device.waitUntil.result",
    direction: "host->engine",
    fields: {
      status: { type: S(["matched", "timeout", "tree_timeout", "tree_unavailable", "device_offline", "device_unauthorized", "popup", "takeover", "human_only", "outside_target_app"]) },
      ms: { type: N }, polls: { type: N },
      observation: { type: obj(OBSERVATION_FIELDS), optional: true },
    },
    check(value) {
      if (!value.observation) return null;
      const frame = value.observation as { treeXml: string | null; treeError: string | null };
      return value.status === "matched" && frame.treeXml && !frame.treeError ? null : "只有命中的新观察可继续使用";
    },
  },
  {
    name: "device.prepareTap",
    direction: "engine->host",
    fields: {
      deviceId: { type: S() }, runId: { type: S() },
      action: { type: obj({ kind: { type: S(["tap"]) }, target: { type: obj({ bounds: { type: arr(N) } }) } }) },
    },
  },
  {
    name: "device.prepareTap.result",
    direction: "host->engine",
    fields: { prepared: { type: B } },
  },
  {
    name: "device.act",
    direction: "engine->host",
    check(value) {
      const action = value.action as Record<string, unknown>;
      const target = action.target as { locator?: unknown; bounds?: number[] } | undefined;
      if (target?.locator === undefined) return null;
      if (!["tap", "longPress"].includes(String(action.kind)) || action.x !== undefined || action.y !== undefined ||
          !validLocator(target.locator) || !Array.isArray(target.bounds) || target.bounds.length !== 4 ||
          !target.bounds.every(Number.isSafeInteger) || target.bounds[0]! >= target.bounds[2]! ||
          target.bounds[1]! >= target.bounds[3]!) return "定位动作需要唯一条件与同帧控件边界";
      return null;
    },
    fields: {
      deviceId: { type: S() },
      runId: { type: S() },
      actionId: { type: S() },
      action: {
        type: obj({
          kind: { type: S(["tap", "longPress", "swipe", "text", "key", "back", "home", "launch", "stop", "keyboard", "navigate"]) },
          searchSubmit: { type: B, optional: true },
          searchTab: { type: obj({ keyword: { type: S() }, category: { type: S(["综合", "视频", "用户", "直播"]) } }), optional: true },
        }),
      },
    },
  },
  {
    name: "device.act.result",
    direction: "host->engine",
    fields: {
      ok: { type: B },
      ms: { type: N, optional: true },
      preflightMs: { type: N, optional: true },
      dispatchAtMs: { type: N, optional: true },
      firstChangeMs: { type: N, optional: true },
      control: { type: obj({ queueMs: { type: N }, writeMs: { type: N } }), optional: true },
      via: { type: S(["ime", "input", "paste", "scrcpy-text", "scrcpy"]), optional: true },
      outcomeUnknown: { type: B, optional: true },
      errorCode: { type: S(), optional: true },
      suggestion: { type: S(), optional: true },
      // 执行过程中值得记下的事（如自动切回输入法、清空改用逐字删除）：引擎写进轨迹，排障要用
      notes: { type: arr(S()), optional: true },
      error: { type: S(), optional: true },
      gate: { type: obj({ id: { type: S() }, what: { type: S() }, why: { type: S() }, completionCondition: { type: S() } }), optional: true },
      blocked: {
        type: obj({ reason: { type: S(["commit_denied", "takeover", "human_only", "tainted"]) }, word: { type: S(), optional: true }, askId: { type: S(), optional: true } }),
        optional: true,
      },
    },
    // 契约 §2.2：blocked 与 error 严格分开——一个是底线拦截，一个是设备故障
    check: (v) => {
      if (v["blocked"] !== undefined && v["error"] !== undefined) return "blocked 与 error 不能同时出现：一个是被底线拦下，一个是设备故障";
      if (v["outcomeUnknown"] && (v["ok"] || v["blocked"] || v["gate"])) return "结果未知的动作不能同时成功、被拦截或等待环境处理";
      return null;
    },
  },
  {
    name: "assistance.request",
    direction: "engine->host",
    fields: {
      runId: { type: S() },
      requestId: { type: S() },
      kind: { type: S(["security", "knowledge", "clarify"]) },
      what: { type: S() },
      why: { type: S() },
      completionCondition: { type: S() },
      timeoutS: { type: N },
      notifyTargets: { type: arr(S()) },
    },
    // 业务澄清必须有明确的完成条件：不然人不知道该回答什么（D3）
    check: (v) => (v["kind"] === "clarify" && String(v["completionCondition"] ?? "").trim() === "" ? "clarify 必须有完成条件：写明要人回答什么" : null),
  },
  {
    name: "run.event",
    direction: "engine->host",
    fields: { runId: { type: S() }, event: { type: ANY } },
  },
  {
    name: "feedback.diagnostic.reply", direction: "engine->host",
    fields: {recent:{type:arr(ANY),optional:true},preview:{type:ANY,optional:true},request:{type:ANY,optional:true},registration:{type:ANY,optional:true}},
  },
  {
    name: "feedback.eraseRequest.reply", direction: "engine->host",
    fields: { request: { type: nullable(obj({ path: {type:S()}, body: {type:S()}, at: {type:S()}, keyId: {type:S()}, signature: {type:S()} })) } },
  },
  {
    name: "android.plan.reply", direction: "engine->host",
    fields: { action: { type: ANY } },
  },
  {
    name: "knowledge.demonstrateSearch.reply", direction: "engine->host", fields: { id: { type: S() } },
  },
  {
    name: "knowledge.inventory.reply", direction: "engine->host",
    fields: { app: { type: S() }, version: { type: S() }, pages: { type: N }, paths: { type: N }, profiles: { type: N },
      templates: { type: N }, covered: { type: N }, attempts: { type: N }, independent: { type: N },
      recent: { type: obj({ eligible:{type:N}, completed:{type:N}, tasks:{type:arr(obj({
        name:{type:S()}, tasks:{type:N}, passed:{type:N}, independent:{type:N},
      }))} }), optional:true },
      skills: { type: arr(obj({ id: { type: S() }, name: { type: S() }, version: { type: S() }, steps: { type: N },
        source: { type: S(["local", "user", "maintainer", "public", "demonstration", "exploration"]) }, verified: { type: B }, verifiedApp: { type: nullable(S()) },
        verifiedAt: { type: nullable(N) }, trial: { type: nullable(S()) } })) } },
  },
  {
    // 复验队列的应答（宿主在空闲窗口按它发起 run.start(origin:"revalidation")）
    name: "knowledge.revalidation_queue.reply",
    direction: "engine->host",
    fields: {
      jobs: {
        type: arr(
          obj({
            playbookId: { type: S() },
            taskText: { type: S() },
            app: { type: S() },
            trialSkillId: { type: S(), optional: true },
            reasons: { type: arr(S(["suspect", "stale", "skill_trial", "local_trial"])) },
            daysSinceSuccess: { type: nullable(N) },
          }),
        ),
      },
    },
  },
  {
    // 技能库整理的结果（curator 计划/报告）
    name: "skills.curator.reply",
    direction: "engine->host",
    fields: { report: { type: ANY } },
  },
  {
    // 失败研究的结果（处理了多少条、剩余多少条、每条结论）
    name: "evolution.research.reply",
    direction: "engine->host",
    fields: { report: { type: ANY } },
  },
  {
    // 进化周期的结果（统计快照、失败簇、提案数、上报包是否已交给宿主）
    name: "evolution.cycle.reply",
    direction: "engine->host",
    fields: { report: { type: ANY } },
  },
  {
    // 引擎把脱敏的周期上报包交给宿主（12-15 计划 Task 7）：宿主只落盘/转交，引擎不直接发 HTTP
    name: "feedback.evolution",
    direction: "engine->host",
    fields: { packageId: { type: S() }, createdAt: { type: S() }, schema: { type: N }, package: { type: ANY } },
  },
  {
    // 宿主对上报包的应答：accepted=false 时带原因；引擎据此决定是否保留待传
    name: "feedback.evolution.result",
    direction: "host->engine",
    fields: { accepted: { type: B }, reason: { type: S(), optional: true } },
  },
  { name: "feedback.sync.reply", direction: "engine->host", fields: {report:{type:ANY}} },
  {
    name: "feedback.http", direction: "engine->host",
    fields: { path:{type:S()}, body:{type:S()}, at:{type:S()}, keyId:{type:S()}, signature:{type:S()} },
  },
  {
    name: "memory.reflectPending.reply", direction: "engine->host",
    fields: { calls: { type: arr(obj({
      kind:{type:S(["reflection","research"])}, runId:{type:S()}, model:{type:S()}, cost:{type:N},
      input:{type:N}, output:{type:N}, ms:{type:N}, ok:{type:B}, receiptId:{type:S(),optional:true},
      attempts:{type:N,optional:true}, incompleteUsage:{type:B,optional:true},
    })) } },
  },
  {
    name: "run.finished",
    direction: "engine->host",
    fields: {
      learningPending: {type:B,optional:true},
      progress: {type:S(),optional:true},
      runId: { type: S() },
      outcome: { type: S(["success", "fail", "partial", "aborted"]) },
      result: { type: S() },
      selfReported: { type: S(["success", "fail", "unknown"]) },
      lastSeen: { type: arr(S()) },
      steps: { type: N },
      cost: { type: N },
      pendingActionId: { type: S(), optional: true },
      // 宿主底线认出这是提交、引擎自己没认出来时带上的按钮词（卡片据此问用户）
      pendingWord: { type: S(), optional: true },
      pendingContent: { type: S(), optional: true },
      prelimFailureTag: { type: nullable(S()), optional: true },
    },
  },
];

export const MESSAGES: readonly MessageSchema[] = [...HOST_TO_ENGINE, ...ENGINE_TO_HOST];

export function message(name: string): MessageSchema | undefined {
  return MESSAGES.find((m) => m.name === name);
}

/**
 * 发消息前自检（契约 §1.1）：形状不对就当场抛错，不要发到线上再靠对端猜。
 * 未知字段照旧忽略。
 */
export function assertMessage(name: string, payload: unknown): void {
  const schema = message(name);
  if (!schema) throw new Error(`契约里没有这条消息：${name}`);
  const v = validate(schema, payload);
  if (!v.ok) throw new Error(`${name} 不符合契约：${v.errors.join("；")}`);
}
