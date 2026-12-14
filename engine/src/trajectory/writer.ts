import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  ANNOTATION_TYPES,
  EVENT_TYPES,
  SCHEMA_VERSION,
  type AnyTrajectoryEvent,
  type BlobRef,
  type EventType,
  type Scope,
  type TrajectoryEvent,
} from "./events.ts";
import { createUlidFactory } from "./ulid.ts";

/** 调用方提供的事件草稿；event_id、schema_version、seq、ts 由写入方填写。 */
export type EventDraft<K extends EventType> = Omit<
  TrajectoryEvent<K>,
  "event_id" | "schema_version" | "seq" | "ts"
>;

export interface WriterOptions {
  /** 轨迹根目录，对应规格中的 trajectory/。 */
  root: string;
  now?: () => number;
  newId?: () => string;
  /** 每条事件写入后是否 fsync，默认 true。 */
  fsync?: boolean;
}

export class TrajectoryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TrajectoryError";
    this.code = code;
  }
}

interface RunState {
  scopeKey: string;
  file: string;
  lastSeq: number;
  finished: boolean;
}

const KNOWN_TYPES = new Set<string>(EVENT_TYPES);
const ANNOTATION = new Set<string>(ANNOTATION_TYPES);
const SAFE_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

/**
 * 轨迹写入方：只追加。
 * 同一个轨迹根目录同一时刻只能由一个进程内的一个写入方实例写入。
 */
export class TrajectoryWriter {
  readonly root: string;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly fsync: boolean;
  private readonly runs = new Map<string, RunState>();

  constructor(opts: WriterOptions) {
    this.root = opts.root;
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? createUlidFactory(this.now);
    this.fsync = opts.fsync ?? true;
  }

  append<K extends EventType>(draft: EventDraft<K>): TrajectoryEvent<K> {
    if (!KNOWN_TYPES.has(draft.type)) {
      throw new TrajectoryError("unknown_type", `未知的事件类型：${String(draft.type)}`);
    }
    const isAnnotation = ANNOTATION.has(draft.type);
    if (isAnnotation !== (draft.source === "annotation")) {
      throw new TrajectoryError(
        "source_mismatch",
        `${draft.type} 的 source 必须${isAnnotation ? "" : "不"}是 annotation`,
      );
    }
    const scopeKey = scopeKeyOf(draft.scope);
    const ts = new Date(this.now()).toISOString();

    if (draft.run_id === null) {
      if (isAnnotation) {
        throw new TrajectoryError("annotation_needs_run", "人工记录必须属于某次运行");
      }
      // 不属于任何运行的事件写入所属作用域自己的事件流，敏感内容不离开作用域
      const event = this.build(draft, null, ts);
      const dir = join(this.root, scopeKey);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "events.jsonl");
      if (existsSync(file)) repairTrailingNewline(file);
      this.writeLine(file, event);
      return event;
    }

    assertSafeId(draft.run_id, "run_id");
    const state = this.loadRun(draft.run_id, scopeKey);

    if (state.lastSeq === 0 && draft.type !== "RunStarted") {
      throw new TrajectoryError("run_not_started", "一次运行的第一条事件必须是 RunStarted");
    }
    if (state.lastSeq > 0 && draft.type === "RunStarted") {
      throw new TrajectoryError("run_already_started", `运行 ${draft.run_id} 已经开始过`);
    }
    if (state.finished && !isAnnotation) {
      throw new TrajectoryError("run_finished", `运行 ${draft.run_id} 已结束，只能追加人工记录`);
    }

    const event = this.build(draft, state.lastSeq + 1, ts);
    mkdirSync(join(state.file, ".."), { recursive: true });
    this.writeLine(state.file, event);
    state.lastSeq += 1;
    if (draft.type === "RunFinished") state.finished = true;
    return event;
  }

  /** 按内容哈希存放截图或控件树；同一作用域内去重，不跨作用域共享。 */
  putBlob(scope: Scope, data: Uint8Array, kind: "png" | "xml"): BlobRef {
    const sha256 = createHash("sha256").update(data).digest("hex");
    const dir = join(this.root, scopeKeyOf(scope), "blobs");
    const path = join(dir, `${sha256}.${kind}`);
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true });
      const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
      writeFileSync(tmp, data);
      renameSync(tmp, path);
    }
    return { sha256, kind, bytes: data.byteLength };
  }

  private build<K extends EventType>(
    draft: EventDraft<K>,
    seq: number | null,
    ts: string,
  ): TrajectoryEvent<K> {
    return {
      event_id: this.newId(),
      schema_version: SCHEMA_VERSION,
      type: draft.type,
      run_id: draft.run_id,
      seq,
      ts,
      scope: draft.scope,
      device_id: draft.device_id,
      source: draft.source,
      causation_id: draft.causation_id,
      subgoal_id: draft.subgoal_id,
      payload: draft.payload,
    };
  }

  private loadRun(runId: string, scopeKey: string): RunState {
    const cached = this.runs.get(runId);
    if (cached) {
      if (cached.scopeKey !== scopeKey) throw scopeMismatch(runId, cached.scopeKey, scopeKey);
      return cached;
    }
    const owner = findRunOwner(this.root, runId);
    if (owner !== null && owner !== scopeKey) throw scopeMismatch(runId, owner, scopeKey);

    const file = join(this.root, scopeKey, "runs", runId, "events.jsonl");
    const state: RunState = { scopeKey, file, lastSeq: 0, finished: false };
    if (existsSync(file)) {
      repairTrailingNewline(file);
      for (const e of parseLines(readFileSync(file, "utf8")).events) {
        if (typeof e.seq === "number" && e.seq > state.lastSeq) state.lastSeq = e.seq;
        if (e.type === "RunFinished") state.finished = true;
      }
    }
    this.runs.set(runId, state);
    return state;
  }

  private writeLine(file: string, event: AnyTrajectoryEvent | TrajectoryEvent): void {
    const fd = openSync(file, "a");
    try {
      writeSync(fd, JSON.stringify(event) + "\n");
      if (this.fsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

// ---- 读取 ----

export interface ReadResult {
  events: AnyTrajectoryEvent[];
  /** 无法解析的行数（例如崩溃时写了一半的行），这些行被跳过。 */
  corruptLines: number;
}

export function readRun(root: string, scope: Scope, runId: string): ReadResult {
  assertSafeId(runId, "run_id");
  const file = join(root, scopeKeyOf(scope), "runs", runId, "events.jsonl");
  if (!existsSync(file)) return { events: [], corruptLines: 0 };
  return parseLines(readFileSync(file, "utf8"));
}

/** 读取某个作用域中不属于任何运行的事件（作用域事件流）。 */
export function readScopeStream(root: string, scope: Scope): ReadResult {
  const file = join(root, scopeKeyOf(scope), "events.jsonl");
  if (!existsSync(file)) return { events: [], corruptLines: 0 };
  return parseLines(readFileSync(file, "utf8"));
}

/** 列出某个作用域下的全部运行 ID。 */
export function listRuns(root: string, scope: Scope): string[] {
  const dir = join(root, scopeKeyOf(scope), "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((r) => SAFE_ID.test(r) && existsSync(join(dir, r, "events.jsonl"))).sort();
}

/** 列出轨迹根目录下已经存在的全部作用域。 */
export function listScopes(root: string): Scope[] {
  const scopes: Scope[] = [];
  if (existsSync(join(root, "user"))) scopes.push({ kind: "user" });
  const accountsDir = join(root, "account");
  if (existsSync(accountsDir)) {
    for (const acc of readdirSync(accountsDir)) {
      if (SAFE_ID.test(acc) && statSync(join(accountsDir, acc)).isDirectory()) {
        scopes.push({ kind: "account", account_id: acc });
      }
    }
  }
  return scopes;
}

// ---- 内部工具 ----

/** 读取作用域内的一个 blob；不存在时返回 null。 */
export function readBlob(root: string, scope: Scope, ref: BlobRef): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/.test(ref.sha256) || (ref.kind !== "png" && ref.kind !== "xml")) return null;
  const path = join(root, scopeKeyOf(scope), "blobs", `${ref.sha256}.${ref.kind}`);
  return existsSync(path) ? readFileSync(path) : null;
}

function scopeKeyOf(scope: Scope): string {
  if (scope.kind === "user") return "user";
  assertSafeId(scope.account_id, "account_id");
  return join("account", scope.account_id);
}

function assertSafeId(id: string, field: string): void {
  if (!SAFE_ID.test(id) || id === "." || id === "..") {
    throw new TrajectoryError("unsafe_id", `${field} 含有不允许的字符：${JSON.stringify(id)}`);
  }
}

function scopeMismatch(runId: string, owner: string, requested: string): TrajectoryError {
  return new TrajectoryError(
    "scope_mismatch",
    `运行 ${runId} 属于作用域 ${owner}，不能写入 ${requested}`,
  );
}

/** 在磁盘上查找某次运行已归属的作用域；没有则返回 null。 */
function findRunOwner(root: string, runId: string): string | null {
  if (existsSync(join(root, "user", "runs", runId))) return "user";
  const accountsDir = join(root, "account");
  if (!existsSync(accountsDir)) return null;
  for (const acc of readdirSync(accountsDir)) {
    const p = join(accountsDir, acc, "runs", runId);
    if (existsSync(p) && statSync(p).isDirectory()) return join("account", acc);
  }
  return null;
}

/** 崩溃可能留下没有换行结尾的半行；补一个换行，让后续事件从新行开始。 */
function repairTrailingNewline(file: string): void {
  const size = statSync(file).size;
  if (size === 0) return;
  const fd = openSync(file, "r+");
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    if (last[0] !== 0x0a) writeSync(fd, "\n", size);
  } finally {
    closeSync(fd);
  }
}

function parseLines(text: string): ReadResult {
  const events: AnyTrajectoryEvent[] = [];
  let corruptLines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const obj = JSON.parse(line) as AnyTrajectoryEvent;
      if (typeof obj !== "object" || obj === null || !KNOWN_TYPES.has(obj.type)) {
        corruptLines++;
        continue;
      }
      events.push(obj);
    } catch {
      corruptLines++;
    }
  }
  return { events, corruptLines };
}
