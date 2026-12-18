import { execFileSync } from "node:child_process";
import { signCloudRequest } from "../src/feedback/cloud-request.ts";

/** 联调端口只走回环。真机模式的 HTTP 由 Android curl 发出，私钥不进入手机。 */
export function cloudHttp(origin: string, identity: { keyId: string; privateKeyPem: string }, transport?: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) throw new Error("仅支持本机联调地址");
  if (transport && !/^\d+$/.test(transport)) throw new Error("ADB 传输编号不合法");
  return async (path: string, data?: unknown) => {
    const method = data === undefined ? "GET" : "POST";
    const { body, at, signature } = signCloudRequest(identity, path, data);
    const headers = {
      "Content-Type": "application/json",
      "X-Client-Key-Id": identity.keyId,
      "X-Request-Time": at,
      "X-Request-Signature": signature,
    };
    const url = origin + path;
    if (transport) {
      const args = ["curl", "-q", "--noproxy", "*", "-fsS", "--max-time", "12", "-X", method];
      for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
      if (body) args.push("--data-binary", "@-");
      args.push(url);
      const command = args.map((a) => "'" + a.replaceAll("'", "'\\''") + "'").join(" ");
      const text = execFileSync("adb", ["-t", transport, "shell", "-T", command], {
        input: body,
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 2 ** 20,
      });
      return JSON.parse(text);
    }
    const res = await fetch(url, { method, headers, body: body || undefined, signal: AbortSignal.timeout(12000), redirect: "error" });
    if (!res.ok || Number(res.headers.get("content-length")) > 2 ** 20) throw new Error(`云端请求失败：${res.status}`);
    return res.json();
  };
}
