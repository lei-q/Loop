import { createServer } from "node:https";
import type { IncomingMessage } from "node:http";
import { MAX_PACKAGE_BYTES } from "./protocol.ts";

/** 公网只接收安装签名的客户端操作。发布、审核、配置和签发凭据留在内部服务。 */
export interface GatewayConfig {
  upstream: string;
  clientServiceToken: string;
  cert: string;
  key: string;
}

function clientLimit(method: string, path: string) {
  if (method === "GET" && /^\/v1\/evolution\/bundles\?[A-Za-z0-9._=&%-]{1,1024}$/.test(path)) return 0;
  if (method !== "POST") return null;
  if (path === "/v1/evolution/ingest") return MAX_PACKAGE_BYTES;
  if (/^\/v1\/evolution\/diagnostics\/(history|submit|withdraw)$/.test(path)) return 32 * 1024;
  if (/^\/v1\/evolution\/(installations(\/(rotate|revoke|erase))?|bundles\/bnd-[a-f0-9]{16}\/receipt)$/.test(path))
    return 1024;
  return null;
}

async function boundedBody(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createClientGateway(config: GatewayConfig) {
  const base = new URL(config.upstream);
  if (base.origin !== config.upstream || base.protocol !== "http:" || base.hostname !== "127.0.0.1")
    throw Error("发布服务必须使用本机回环地址");
  if (typeof config.clientServiceToken !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(config.clientServiceToken))
    throw Error("缺少客户端网关凭据");
  return createServer(
    { cert: config.cert, key: config.key, minVersion: "TLSv1.2", requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      const respond = (status: number, body: string) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(body);
      };
      const path = req.url ?? "";
      const method = req.method ?? "";
      if (method === "GET" && path === "/health") {
        try {
          const res = await fetch(config.upstream + path, { redirect: "error", signal: AbortSignal.timeout(3000) });
          const health = await res.json();
          if (res.status === 200 && health?.ok === true && health.service === "evolution") {
            return respond(200, '{"ok":true,"service":"evolution-gateway"}');
          }
        } catch { /* Report upstream failures without exposing connection details. */ }
        return respond(503, '{"ok":false,"service":"evolution-gateway"}');
      }
      const limit = clientLimit(method, path);
      if (limit === null) return respond(404, '{"error":"not_found"}');
      if (method === "POST" && req.headers["content-type"]?.split(";")[0] !== "application/json")
        return respond(415, '{"error":"bad_content_type"}');
      try {
        const body = await boundedBody(req, limit);
        if (!body) return respond(413, '{"status":"rejected","code":"too_large","reason":"请求体过大"}');
        const headers = new Headers({
          "Content-Type": "application/json",
          Authorization: "Bearer " + config.clientServiceToken,
        });
        for (const name of ["x-client-key-id", "x-request-time", "x-request-signature"]) {
          const value = req.headers[name];
          if (typeof value !== "string" || value.length > 256) return respond(401, '{"error":"unauthorized"}');
          headers.set(name, value);
        }
        const result = await fetch(config.upstream + path, {
          method,
          headers,
          body: method === "POST" ? body : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        });
        if (Number(result.headers.get("content-length")) > 1024 * 1024) {
          await result.body?.cancel();
          throw Error("回执过大");
        }
        const text = await result.text();
        if (Buffer.byteLength(text) > 1024 * 1024) throw Error("回执过大");
        respond(result.status, text);
      } catch {
        respond(503, '{"status":"retryable","reason":"发布服务不可用"}');
      }
    },
  );
}
