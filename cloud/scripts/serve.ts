import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClientGateway, type GatewayConfig } from "../src/gateway.ts";
import { createCloudServer } from "../src/server.ts";
import type { CloudServiceConfig } from "../src/service.ts";

/**
 * 本地云端服务入口（P0）：读取配置 JSON 后监听 HTTP。
 * 用法：node scripts/serve.ts --config cloud.local.json [--port 8787] [--host 127.0.0.1] [--data <dir>]
 * 配置字段：clientPublicKeys（keyId → PEM）、bundleKeyId、bundlePrivateKeyPem、dataDir，
 * 以及可选的 minClientVersion / maxClientVersion / engineMajor / dailyUploadLimit 等。
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv.includes("--help")) {
  console.log("用法：node scripts/serve.ts --config <json> [--port 8787] [--host 127.0.0.1] [--data <dir>]");
  console.log("HTTPS 网关：--gateway --config <网关配置> [--port 8443] [--host 127.0.0.1]");
  process.exit(0);
}

const configFile = arg("config");
if (!configFile || !existsSync(configFile)) {
  console.error("缺少 --config 配置文件（不存在或未提供）");
  process.exit(1);
}
function start(file: string) {
  const raw = JSON.parse(readFileSync(resolve(file), "utf8"));
  const host = arg("host") ?? "127.0.0.1";
  if (process.argv.includes("--gateway")) {
    if (Object.keys(raw).sort().join(" ") !== "cert clientServiceToken key upstream") throw Error("需要独立的 HTTPS 网关配置");
    const server = createClientGateway(raw as GatewayConfig);
    const port = Number(arg("port") ?? "8443");
    server.listen(port, host, () => console.log("client gateway listening https://" + host + ":" + port));
    return server;
  }
  const config: CloudServiceConfig = {
    ...raw,
    dataDir: arg("data") ?? raw.dataDir ?? "./cloud-data",
    clientPublicKeys: raw.clientPublicKeys ?? {},
    clientInstallations: raw.clientInstallations ?? {},
    bundleKeyId: raw.bundleKeyId ?? "cloud-bundle-key",
  };
  if (!config.bundlePrivateKeyPem) throw Error("配置缺少云端反馈包签名私钥");
  const port = Number(arg("port") ?? "8787");
  if (host !== "127.0.0.1" && !(process.env.LOOP_CLOUD_CONTAINER === "1" && (host === "0.0.0.0" || host === "172.17.0.1")))
    throw new Error("发布服务仅允许回环地址");
  const { server } = createCloudServer(config);
  server.listen(port, host, () => console.log("cloud listening http://" + host + ":" + port + " data=" + config.dataDir));
  return server;
}
const server = start(configFile);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
