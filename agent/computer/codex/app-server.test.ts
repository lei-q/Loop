import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAppServer, codexProviderConfig, probeCodex } from "./app-server";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fakeServer(): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-codex-") );
  dirs.push(dir);
  const path = join(dir, "codex");
  writeFileSync(path, `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"version":"test-server"}}}' ;;
  esac
done
`);
  chmodSync(path, 0o755);
  return path;
}

function protocolServer(responses: string): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-codex-protocol-"));
  dirs.push(dir);
  const path = join(dir, "codex");
  writeFileSync(path, `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'\"method\":\"initialize\"'*) echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;;
    *'\"method\":\"thread/start\"'*) echo '${responses}' ;;
  esac
done
`);
  chmodSync(path, 0o755);
  return path;
}

function exitingServer(stderr: string): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-codex-exit-"));
  dirs.push(dir);
  const path = join(dir, "codex");
  writeFileSync(path, "#!/bin/sh\nprintf '%s\\n' '" + stderr + "' >&2\nexit 1\n");
  chmodSync(path, 0o755);
  return path;
}

describe("CodexAppServer", () => {
  test("initializes the app-server and reports its version", async () => {
    const server = new CodexAppServer(fakeServer());
    await expect(server.start()).resolves.toEqual({ threadId: null, serverVersion: "test-server" });
    await server.stop();
  });

  test("provider config uses Responses and keeps the key in env", () => {
    const config = codexProviderConfig({ id: "loop", model: "gpt-6-astra", baseUrl: "https://api.example.com/v1", apiKey: "secret", contextWindow: 100000 });
    expect(config.model_provider).toBe("loop_loop");
    expect(config.model_providers.loop_loop.wire_api).toBe("responses");
    expect(config.env.LOOP_CODEX_KEY).toBe("secret");
    expect(JSON.stringify(config.model_providers)).not.toContain("secret");
    expect(config.web_search).toBe("disabled");
  });
  test("probe always closes the child process", async () => {
    await expect(probeCodex(fakeServer())).resolves.toMatchObject({ serverVersion: "test-server" });
  });
  test("includes stderr when app-server exits", async () => {
    await expect(probeCodex(exitingServer("browser bootstrap failed"))).rejects.toThrow("browser bootstrap failed");
  });
  test("rejects a thread response without an id", async () => {
    const server = new CodexAppServer(protocolServer('{"jsonrpc":"2.0","id":2,"result":{"thread":{}}}'));
    await server.start();
    await expect(server.startThread({})).rejects.toThrow("没有返回 thread id");
    await server.stop();
  });
});

test("Codex accepts only the designated local llama.cpp Responses endpoint over HTTP", () => {
  const local = { id: "loop_local_llamacpp", model: "local", apiKey: "local", baseUrl: "http://127.0.0.1:8080/v1" };
  const cfg = codexProviderConfig(local);
  expect(cfg.model_providers[cfg.model_provider].wire_api).toBe("responses");
  expect(() => codexProviderConfig({ ...local, id: "other" })).toThrow();
  expect(() => codexProviderConfig({ ...local, baseUrl: "http://example.org/v1" })).toThrow();
});
