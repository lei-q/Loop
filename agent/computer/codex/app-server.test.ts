import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAppServer, codexProviderConfig, probeCodex } from "./app-server";
import { runComputerTask, stopComputerTask, type ComputerEvent } from "./task";

const cwd = process.cwd();
let fixture: string | undefined;
afterEach(async () => {
  if (!fixture) return;
  process.chdir(cwd);
  // Windows can keep the child process's working directory locked briefly after kill().
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(fixture, { recursive: true, force: true });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt >= 10) throw error;
      await Bun.sleep(30);
    }
  }
  fixture = undefined;
});

// The client launches "<executable> app-server". Use a JS fixture so it works
// on Windows without a Unix shell or an executable shebang.
function fakeServer(failure?: string, answer?: string) {
  fixture = mkdtempSync(join(tmpdir(), "loop-codex-"));
  writeFileSync(join(fixture, "app-server.js"), `
    const { createInterface } = require("node:readline");
    const failure = ${JSON.stringify(failure)};
    if (failure) { console.error(failure); process.exit(1); }
    createInterface({ input: process.stdin }).on("line", (line) => {
      const {id, method, params} = JSON.parse(line);
      if (id == null) return;
      if (method === "thread/start" && ${answer !== undefined}) {
        console.log(JSON.stringify({id, result:{thread:{id:"mock-thread"}}}));
        return;
      }
      if (method === "turn/start") {
        const fs = require("node:fs");
        fs.appendFileSync("requests.jsonl", line + "\\n");
        if (params.threadId === "mock-thread" && params.input[0].text.includes("缺少必要列")) {
          fs.writeFileSync("sales.csv", "标题,销量\\n甲,1");
        } else if (params.input[0].text.includes("sales.csv")) {
          fs.writeFileSync("sales.csv", "标题,价格\\n甲,1");
        }
        console.log(JSON.stringify({id, result:{turn:{id:"mock-turn-" + id}}}));
        console.log(JSON.stringify({method:"turn/completed",params:{turn:{id:"mock-turn-" + id,status:"completed",summary:${JSON.stringify(answer)}}}}));
        return;
      }
      const result = method === "initialize"
        ? { serverInfo: { version: process.env.CODEX_HOME } }
        : { thread: {} };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  `);
  process.chdir(fixture);
  return Bun.which("node") ?? process.execPath;
}

function slowServer() {
  fixture = mkdtempSync(join(tmpdir(), "loop-codex-stop-"));
  writeFileSync(join(fixture, "app-server.js"), `
    const { createInterface } = require("node:readline");
    let turnId = "slow-turn";
    createInterface({ input: process.stdin }).on("line", line => {
      const {id, method} = JSON.parse(line);
      if (id == null) return;
      if (method === "initialize") { console.log(JSON.stringify({jsonrpc:"2.0",id,result:{serverInfo:{version:"fixture"}}})); return; }
      if (method === "thread/start") { console.log(JSON.stringify({jsonrpc:"2.0",id,result:{thread:{id:"slow-thread"}}})); return; }
      if (method === "turn/start") { console.log(JSON.stringify({jsonrpc:"2.0",id,result:{turn:{id:turnId}}})); return; }
      console.log(JSON.stringify({jsonrpc:"2.0",id,result:{}}));
    });
  `);
  process.chdir(fixture);
  return Bun.which("node") ?? process.execPath;
}

describe("CodexAppServer", () => {
  test("停止运行中的电脑任务后只产生 stopped 终态", async () => {
    const executable = slowServer();
    const events: ComputerEvent[] = [];
    const run = runComputerTask({taskId:"stop-me",goal:"等待停止",workdir:fixture!,executable,model:"mock",baseUrl:"https://example.invalid",apiKey:"mock"}, e => events.push(e), {CODEX_HOME:fixture!});
    for (let i = 0; i < 100 && !events.some(e => e.kind === "started"); i++) await Bun.sleep(20);
    expect(stopComputerTask("stop-me")).toBe(true);
    await run;
    const finished = events.find(e => e.kind === "finished")?.payload as any;
    expect(finished).toMatchObject({status:"stopped"});
    expect(events.filter(e => e.kind === "finished")).toHaveLength(1);
  });
  test("只在原会话补作一次未通过验收的本地文件，二次回读通过才完成", async () => {
    const executable = fakeServer(undefined, "已生成表格");
    const events: ComputerEvent[] = [];
    await runComputerTask({taskId:"report",goal:"生成销量表格",workdir:fixture!,executable,
      deliverables:[{path:"./sales.csv",fields:["标题","销量"]}],
      model:"mock",baseUrl:"https://example.invalid",apiKey:"mock"}, e => events.push(e), {CODEX_HOME:fixture!});
    expect(events.filter(e=>e.kind==="finished").map(e=>e.payload)).toMatchObject([{status:"done"}]);
    expect(events.filter(e=>e.kind==="started")).toHaveLength(1);
    expect(readFileSync(join(fixture!,"requests.jsonl"),"utf8").trim().split("\n")).toHaveLength(2);
  });
  test("回合已结束但销量表格缺失时返回失败，保留原始阻碍", async () => {
    const executable = fakeServer(undefined, "缺少原始数据，无法导出表格");
    const events: ComputerEvent[] = [];
    await runComputerTask({taskId:"report", goal:"生成销量表格文件", workdir:fixture!, executable,
      model:"mock",baseUrl:"https://example.invalid",apiKey:"mock"}, e => events.push(e), {CODEX_HOME:fixture!});
    expect(events.find(e => e.kind === "finished")?.payload).toMatchObject({
      status:"failed",error:expect.stringContaining("缺少原始数据"),
    });
    expect(events.filter(e => e.kind === "turn/completed")).toHaveLength(1);
  });
  test("initializes the app-server and reports its version", async () => {
    const executable = fakeServer();
    const home = join(fixture!, "custom-home");
    const server = new CodexAppServer(executable, { CODEX_HOME: home });
    try {
      await expect(server.start()).resolves.toEqual({ threadId: null, serverVersion: home });
    } finally { await server.stop(); }
  });

  test("provider config uses Responses and keeps the key in env", () => {
    const config = codexProviderConfig({ id: "loop", model: "gpt-6-astra", baseUrl: "https://api.example.com/v1", apiKey: "secret", contextWindow: 100000 });
    expect(config.model_provider).toBe("loop_loop");
    expect(config.model_providers.loop_loop.wire_api).toBe("responses");
    expect(config.env.LOOP_CODEX_KEY).toBe("secret");
    expect(JSON.stringify(config.model_providers)).not.toContain("secret");
    expect(config.web_search).toBe("disabled");
  });
  test("probe uses the Loop home even when launched from another Codex", async () => {
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(tmpdir(), "desktop-home");
    try {
      await expect(probeCodex(fakeServer())).resolves.toMatchObject({
        serverVersion: join(homedir(), ".loop", "codex", "home"),
      });
    } finally {
      if (previous == null) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
  });
  test("includes stderr when app-server exits", async () => {
    await expect(probeCodex(fakeServer("browser bootstrap failed"))).rejects.toThrow("browser bootstrap failed");
  });
  test("rejects a thread response without an id", async () => {
    const server = new CodexAppServer(fakeServer());
    try {
      await server.start();
      const response = await server.startThread({}).catch(error => error);
      expect(response).toBeInstanceOf(Error);
      expect(response.message).toContain("没有返回 thread id");
    } finally { await server.stop(); }
  });
});

test("Codex accepts only the designated local llama.cpp Responses endpoint over HTTP", () => {
  const local = { id: "loop_local_llamacpp", model: "local", apiKey: "local", baseUrl: "http://127.0.0.1:8080/v1" };
  const cfg = codexProviderConfig(local);
  expect(cfg.model_providers[cfg.model_provider].wire_api).toBe("responses");
  expect(() => codexProviderConfig({ ...local, id: "other" })).toThrow();
  expect(() => codexProviderConfig({ ...local, baseUrl: "http://example.org/v1" })).toThrow();
});
