import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { EvolutionCloudService, type CloudServiceConfig } from "./service.ts";
import { MAX_PACKAGE_BYTES, verifyEd25519 } from "./protocol.ts";
import type { Member } from "./release.ts";
import { createPublicKey } from "node:crypto";

function publicKey(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("-----BEGIN PUBLIC KEY-----")) return null;
  try {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType === "ed25519" && value === key.export({ type: "spki", format: "pem" }).toString()) return value;
  } catch { return null; }
  return null;
}

function send(res: ServerResponse, status: number, data: unknown) {
  const text = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}
async function read(req: IncomingMessage, limit: number) {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 管理成员与匿名客户端分别鉴权，客户端从不持有审核或发布凭据。 */
export function createCloudServer(config: CloudServiceConfig) {
  const service = new EvolutionCloudService(config);
  const now = config.now ?? Date.now;
  let registrationWindow = 0;
  let registrations = 0;
  const server = createServer(async (req, res) => {
    try {
      const path = req.url ?? "/";
      const url = new URL(path, "http://127.0.0.1");
      const method = req.method;
      if (method === "GET" && ["/", "/health"].includes(url.pathname)) return send(res, 200, { ok: true, service: "evolution" });
      if (method === "GET" && path === "/v1/evolution/status" && !config.members && !config.registration) {
        const { aggregate, ...counts } = service.status();
        return send(res, 200, { ...counts, runs: aggregate?.totals.runs ?? 0 });
      }
      if (path === "/v1/evolution/admin/overview" || path === "/v1/evolution/admin/release") {
        const member = config.members?.find(m => m.token.length >= 24 && req.headers.authorization === "Bearer " + m.token);
        if (!member) return send(res, 401, { error: "没有管理权限" });
        const actor: Member = { name: member.name, role: member.role };
        if (method === "GET" && path.endsWith("/overview")) return send(res, 200, service.overview(actor));
        if (method !== "POST" || !path.endsWith("/release")) return send(res, 405, { error: "不支持该请求" });
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") return send(res, 415, { error: "需要 JSON 请求" });
        const body = await read(req, 64 * 1024);
        if (!body) return send(res, 400, { error: "缺少发布参数" });
        const op = JSON.parse(body);
        if (!op || typeof op.bundleId !== "string" || !Number.isSafeInteger(op.revision)) return send(res, 400, { error: "缺少发布包或版本" });
        const result = service.manage(op, actor);
        return send(res, result.status, result);
      }
      if (config.clientServiceToken && req.headers.authorization !== "Bearer " + config.clientServiceToken)
        return send(res, 401, { error: "缺少客户端网关授权" });
      const diagnostic = method === "POST" && /^\/v1\/evolution\/diagnostics\/(history|submit|withdraw)$/.exec(path);
      const ingest = method === "POST" && path === "/v1/evolution/ingest";
      const register = config.registration && method === "POST" && path === "/v1/evolution/installations";
      const rotate = method === "POST" && path === "/v1/evolution/installations/rotate";
      const revoke = method === "POST" && path === "/v1/evolution/installations/revoke";
      const erase = method === "POST" && path === "/v1/evolution/installations/erase";
      const pull = method === "GET" && url.pathname === "/v1/evolution/bundles";
      const receipt = method === "POST" && /^\/v1\/evolution\/bundles\/(bnd-[a-f0-9]{16})\/receipt$/.exec(path);
      if (!diagnostic && !ingest && !pull && !receipt && !register && !rotate && !revoke && !erase) return send(res, 404, { error: "not_found" });
      if (method === "POST" && req.headers["content-type"]?.split(";")[0] !== "application/json")
        return send(res, 415, { error: "bad_content_type" });
      const body = await read(req, ingest ? (config.maxPackageBytes ?? MAX_PACKAGE_BYTES) : diagnostic ? 32 * 1024 : 1024);
      if (body === null) return send(res, 413, { status: "rejected", code: "too_large", reason: "请求体过大" });
      const key = String(req.headers["x-client-key-id"] ?? "");
      const at = String(req.headers["x-request-time"] ?? "");
      const signature = String(req.headers["x-request-signature"] ?? "");
      const identity = service.resolveIdentity(key) ?? (revoke ? service.revokedIdentity(key) : null);
      const registration = register ? JSON.parse(body) : null;
      const erasure = erase ? JSON.parse(body) : null;
      const id = identity?.installationId ?? registration?.installationId ?? erasure?.installationId;
      const pem = identity?.publicKey ?? publicKey(registration?.publicKey ?? erasure?.publicKey);
      if (
        !id || !pem ||
        !/^\d{13}$/.test(at) ||
        Math.abs(now() - Number(at)) > 300000 ||
        !verifyEd25519(pem, Buffer.from([method, path, at, body].join("\n")), signature)
      )
        return send(res, 401, { error: "unauthorized" });
      res.on("finish", () => console.log(`${method} ${url.pathname} ${res.statusCode}`));
      if (register) {
        if (typeof id !== "string" || !registration || id !== registration.installationId || publicKey(registration.publicKey) !== pem ||
          Object.keys(registration).length !== 2) return send(res, 400, { ok: false });
        if (!identity) {
          const minute = Math.floor(now() / 60_000);
          if (registrationWindow !== minute) { registrationWindow = minute; registrations = 0; }
          if (++registrations > 60) return send(res, 429, { ok: false });
        }
        const ok = service.register(key, id, pem);
        return send(res, ok ? 200 : 403, { ok });
      }
      if (diagnostic) {
        const parsed = JSON.parse(body);
        if (parsed?.installationId !== id) return send(res, 403, { error:"wrong_installation" });
        const result = service.diagnostic(id, diagnostic[1]!, parsed);
        return send(res, result.ok ? 200 : 400, result);
      }
      if (erase) {
        if (erasure?.installationId !== id || Object.keys(erasure).sort().join(" ") !== "installationId publicKey throughMs" ||
            publicKey(erasure.publicKey) !== pem) return send(res, 403, { ok: false });
        if (!identity) {
          if (service.knownIdentity(key) || typeof id !== "string" || !/^anon-[a-f0-9]{24}$/.test(id) || key !== "inst-" + id.slice(5)) {
            return send(res, 403, {ok:false});
          }
          return send(res, 200, { ok: true, packages: 0, receipts: 0 });
        }
        const result = service.eraseFeedback(key, id, erasure.throughMs);
        return send(res, result.ok ? 200 : 400, result);
      }
      if (rotate || revoke) {
        const change = JSON.parse(body);
        if (change?.installationId !== id) return send(res, 403, { ok: false });
        if (Object.keys(change).sort().join(" ") !== (rotate ? "installationId publicKey" : "installationId"))
          return send(res, 400, { ok: false });
        const next = rotate ? publicKey(change.publicKey) : undefined;
        if (rotate && !next) return send(res, 400, { ok: false });
        const ok = service.changeIdentity(key, pem, next ?? undefined);
        return send(res, ok ? 200 : 409, { ok });
      }
      if (ingest) {
        const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
        if (JSON.parse(body)?.integrity?.signature?.keyId !== key) return send(res, 403, { error: "wrong_installation" });
        const r = service.ingest({ headers, rawBody: body });
        return send(res, r.httpStatus, r.body);
      }
      if (pull) {
        const clientVersion = url.searchParams.get("clientVersion");
        const major = url.searchParams.get("engineMajor");
        const appHash = url.searchParams.get("appHash");
        if (
          (appHash !== null && !/^app-[a-f0-9]{16}$/.test(appHash)) ||
          [...url.searchParams.keys()].some(key => !["installationId", "clientVersion", "engineMajor", "appHash"].includes(key) || url.searchParams.getAll(key).length !== 1) ||
          id !== url.searchParams.get("installationId") ||
          !clientVersion ||
          !/^\d+\.\d+\.\d+$/.test(clientVersion) ||
          !major ||
          !/^\d+$/.test(major)
        )
          return send(res, 400, { error: "bad_query" });
        const { bundles, opportunity } = service.pullBundles({ installationId: id, clientVersion, engineMajor: Number(major), ...(appHash ? { appHash } : {}) });
        return send(res, 200, { bundles: bundles.slice(0, 1), opportunity, withdrawals: service.withdrawals() });
      }
      if (receipt) {
        const parsed = JSON.parse(body);
        if (parsed?.installationId !== id) return send(res, 403, { error: "wrong_installation" });
        const r = service.receipt(receipt[1]!, parsed);
        return send(res, r.ok ? 200 : 400, r);
      }
    } catch (e) {
      if (e instanceof SyntaxError) return send(res, 400, { error: "bad_json" });
      send(res, 503, { status: "retryable", reason: "暂时不可用" });
    }
  });
  const maintenance = setInterval(() => {
    try { service.maintain(); }
    catch { console.error("灰度与留存检查失败，下一分钟重试"); }
  }, 60_000);
  maintenance.unref();
  server.once("close", () => { clearInterval(maintenance); service.close(); });
  return { server, service };
}
