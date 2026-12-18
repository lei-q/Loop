import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { EvolutionCloudService, type CloudServiceConfig } from "./service.ts";
import { MAX_PACKAGE_BYTES, verifyEd25519 } from "./protocol.ts";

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

/** 联调服务：只暴露健康检查和签名交换接口，不对外提供运维写权限或样本查询。 */
export function createCloudServer(config: CloudServiceConfig) {
  const service = new EvolutionCloudService(config);
  const now = config.now ?? Date.now;
  const server = createServer(async (req, res) => {
    try {
      const path = req.url ?? "/";
      const url = new URL(path, "http://127.0.0.1");
      const method = req.method;
      if (method === "GET" && ["/", "/health"].includes(url.pathname)) return send(res, 200, { ok: true, service: "evolution" });
      if (method === "GET" && path === "/v1/evolution/status") {
        const { aggregate, ...counts } = service.status();
        return send(res, 200, { ...counts, runs: aggregate?.totals.runs ?? 0 });
      }
      const ingest = method === "POST" && path === "/v1/evolution/ingest";
      const pull = method === "GET" && url.pathname === "/v1/evolution/bundles";
      const receipt = method === "POST" && /^\/v1\/evolution\/bundles\/(bnd-[a-f0-9]{16})\/receipt$/.exec(path);
      if (!ingest && !pull && !receipt) return send(res, 404, { error: "not_found" });
      if (method === "POST" && req.headers["content-type"]?.split(";")[0] !== "application/json")
        return send(res, 415, { error: "bad_content_type" });
      const body = await read(req, ingest ? (config.maxPackageBytes ?? MAX_PACKAGE_BYTES) : 1024);
      if (body === null) return send(res, 413, { status: "rejected", code: "too_large", reason: "请求体过大" });
      const key = String(req.headers["x-client-key-id"] ?? "");
      const at = String(req.headers["x-request-time"] ?? "");
      const signature = String(req.headers["x-request-signature"] ?? "");
      const id = config.clientInstallations[key];
      if (
        !id ||
        !/^\d{13}$/.test(at) ||
        Math.abs(now() - Number(at)) > 300000 ||
        !verifyEd25519(config.clientPublicKeys[key]!, Buffer.from([method, path, at, body].join("\n")), signature)
      )
        return send(res, 401, { error: "unauthorized" });
      res.on("finish", () => console.log(`${method} ${url.pathname} ${res.statusCode}`));
      if (ingest) {
        const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
        const r = service.ingest({ headers, rawBody: body });
        return send(res, r.httpStatus, r.body);
      }
      if (pull) {
        const clientVersion = url.searchParams.get("clientVersion");
        const major = url.searchParams.get("engineMajor");
        if (
          id !== url.searchParams.get("installationId") ||
          !clientVersion ||
          !/^\d+\.\d+\.\d+$/.test(clientVersion) ||
          !major ||
          !/^\d+$/.test(major)
        )
          return send(res, 400, { error: "bad_query" });
        const { bundles } = service.pullBundles({ installationId: id, clientVersion, engineMajor: Number(major) });
        return send(res, 200, { bundles: bundles.slice(0, 1) });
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
  return { server, service };
}
