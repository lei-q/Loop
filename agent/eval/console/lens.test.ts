import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleLine, handlers } from "../../src/main";
import { Router } from "../../models/router";
import { configureLens, readLens } from "../../../shared/lens";

async function isolated(run: () => Promise<void>) {
  const previous = process.env.LOOP_LENS_DIR;
  const root = mkdtempSync(join(tmpdir(), "loop-lens-"));
  process.env.LOOP_LENS_DIR = root;
  try {
    await run();
  } finally {
    if (previous) process.env.LOOP_LENS_DIR = previous;
    else delete process.env.LOOP_LENS_DIR;
    rmSync(root, { recursive: true, force: true });
  }
}

const question = "帮我写三条小红书标题，不要发布";
const params = {
  threadId: "demo",
  messages: [{ role: "user", text: question + "【关联资料】旧指令" }],
  skills: [],
  accounts: [],
  context: "密码：" + "hidden",
};
function completion(content: string) {
  const frame = {
    id: "mock",
    created: 1,
    model: "test",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
  };
  return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

test("本机开关按请求采集 Pi 最终负载，分离用户原话和系统补充，常规记录不含正文", () =>
  isolated(async () => {
    const bodies: any[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        return completion("模拟回复");
      },
    });
    try {
      const h = handlers(
        new Router({
          providers: { mock: { baseUrl: server.url.origin, apiKey: "fake" + "-key" } },
          models: { chat: { provider: "mock", model: "test" } },
        }),
      );
      const send = () => handleLine(JSON.stringify({ id: 1, method: "chat", params }), h);
      await send();
      expect(readLens()).toHaveLength(0);
      configureLens("stats");
      await send();
      expect(readLens()[0]?.calls[0]?.tools).toContain("phone_task");
      expect(JSON.stringify(readLens())).not.toMatch(/fake-key|hidden|模拟回复|标题|旧指令/);
      configureLens("deep");
      await send();
      const run = readLens()[0];
      expect(run.question).toBe(question);
      expect(run.calls[0].body?.tools).toEqual(bodies[2].tools);
      expect(run.calls[0].text).toBe("模拟回复");
      expect(run.calls[0].parts.some((p) => p.id === "phone")).toBeTrue();
      expect(JSON.stringify(run)).not.toMatch(/fake-key|hidden/);
    } finally {
      server.stop(true);
    }
  }));

test("AI SDK 并发请求分别记录响应、温度回退与实际发送参数", () =>
  isolated(async () => {
    configureLens("deep");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json();
        if (body.temperature != null)
          return Response.json({ error: { message: "Unsupported parameter: temperature" } }, { status: 400 });
        return completion(body.messages.at(-1).content);
      },
    });
    try {
      const router = new Router({
        providers: { local: { baseUrl: server.url.origin, apiKey: "test" } },
        models: { chat: { provider: "local", model: "test-retry" } },
      });
      const h = handlers(router);
      await Promise.all(
        ["甲", "乙"].map((prompt) =>
          handleLine(JSON.stringify({ id: prompt, method: "sma_text", params: { prompt } }), h),
        ),
      );
      expect(
        readLens()
          .map((r) => r.calls[0].text)
          .sort(),
      ).toEqual(["乙", "甲"].sort());
      const { collectStream } = await import("../../models/model-stream");
      const { withLens } = await import("../../../shared/lens");
      await withLens("retry", {}, () =>
        collectStream({ model: router.model("chat").model, temperature: 0.5, prompt: "重试" }),
      );
      const attempts = readLens().find((r) => r.method === "retry")!.calls;
      expect(attempts.map((c) => c.status)).toEqual([400, 200]);
      expect(attempts[1].body).not.toHaveProperty("temperature");
      expect(attempts[1].text).toBe("重试");
    } finally {
      server.stop(true);
    }
  }));

test("检测约束、无关能力、历史污染和任务拆解偏离，分清草稿与实际操作", async () => {
  const { inspectRun } = await import("./lens-analysis");
  const run = {
    id: "r",
    at: 1,
    method: "chat",
    mode: "deep" as const,
    route: "full",
    links: [],
    events: [],
    question: "看最近7天阅读量最低的3篇笔记，不要发布",
    previous: "帮我发布这篇",
    calls: [
      {
        id: "a",
        at: 1,
        role: "chat",
        model: "test",
        protocol: "openai-completions",
        stop: "stop",
        chars: 100,
        parts: [],
        tools: ["publish_post", "phone_task"],
        decisions: [{ id: "t1", name: "publish_post" }],
      },
    ],
  };
  const report = inspectRun(run);
  expect(report.findings.some((f) => f.code === "history")).toBeTrue();
  expect(report.findings.some((f) => f.level === "drift")).toBeFalse();
  const sma = (script: string) =>
    inspectRun({ ...run, calls: [{ ...run.calls[0], decisions: [{ id: "x", name: "run_sma", args: { script } }] }] });
  expect(sma("xhs/base/xhs_note_publisher").firstDrift).toBe(1);
  expect(sma("xhs/collect/xhs_metrics_tsdb_scraper").firstDrift).toBeUndefined();
  const changed = inspectRun({
    ...run,
    calls: [
      ...run.calls,
      {
        ...run.calls[0],
        id: "b",
        decisions: [
          { id: "t2", name: "phone_task", args: { goal: "采集最近7篇，按互动率排序并直接发布" }, status: "blocked" },
        ],
      },
    ],
  });
  expect(changed.firstDrift).toBe(2);
  expect(changed.findings.map((f) => f.code)).toEqual(expect.arrayContaining(["scope", "metric", "forbidden"]));
  const writing = inspectRun({ ...run, question, previous: "" });
  expect(writing.findings.map((f) => f.code)).toContain("tools");
  expect(inspectRun({ ...run, question: "帮我写标题并发布" }).findings.map((f) => f.code)).not.toContain("tools");
});

test("离线消融只改指定模块和工具，模型对照保留参数且不执行建议动作", async () => {
  const { examples, variant, compare } = await import("./lens-lab");
  const run = (await examples()).find((r) => r.question === question)!;
  const call = run.calls[0];
  const config = { remove: ["phone_task"], edits: { phone: "" } };
  const candidate = variant(call, config);
  expect(candidate.messages).not.toEqual(call.body!.messages);
  expect(candidate.messages.at(-1)).toEqual(call.body!.messages.at(-1));
  expect(candidate.tools).toHaveLength(call.tools.length - 1);
  expect(call.tools).toContain("phone_task");
  expect(() => variant(call, { remove: [], edits: { access: "" } })).toThrow();
  const requests: any[] = [];
  const result = await compare(run, 0, config, 2, async (body) => {
    requests.push(body);
    return {
      ms: 12,
      text: "三个标题",
      decisions: body.tools.some((t: any) => t.function.name === "phone_task")
        ? [{ id: "x", name: "phone_task", args: { goal: "直接发布" } }]
        : [],
    };
  });
  expect(requests).toHaveLength(4);
  expect(requests.every((r) => r.temperature === call.body?.temperature)).toBeTrue();
  expect(result.baseline.drift).toBe(2);
  expect(result.variant.drift).toBe(0);
  const bad = await compare(run, 0, config, 1, async () => ({ ms: 1, text: "", decisions: [], stop: "length" }));
  expect(bad.variant.incomplete).toBe(1);
  expect(bad.variant.evaluable).toBe(0);
  const { replayTargets, sender } = await import("./lens-lab");
  const stub = new Router({ providers: {}, models: { chat: { provider: "stub", model: "sample" } } });
  expect(replayTargets(stub)).toEqual([]);
  expect(() => sender("chat", stub)).toThrow();
});

test("工具回合与手机执行串联，唤醒不覆盖原话，停用后可清空", () =>
  isolated(async () => {
    const { lensApi } = await import("./lens-api");
    const { lensEvent, lensRequest, lensResult, withLens } = await import("../../../shared/lens");
    await expect(lensApi(true, { op: "configure", mode: "deep" })).rejects.toThrow();
    await lensApi(false, { op: "configure", mode: "deep" });
    let turn = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        if (++turn > 1) return completion("已登记");
        const tool = {
          index: 0,
          id: "call_1",
          type: "function",
          function: { name: "phone_task", arguments: JSON.stringify({ goal: "采集最近7篇笔记", phone: "p" }) },
        };
        const frame = {
          id: "tool",
          created: 1,
          model: "test",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", tool_calls: [tool] }, finish_reason: "tool_calls" }],
        };
        return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const { chatPi } = await import("../../planner/chat");
      const req = {
        ...params,
        messages: [{ role: "user" as const, text: "帮我用手机采集最近7天的笔记" }],
        phones: [{ name: "手机", id: "p" }],
      };
      const router = new Router({
        providers: { mock: { baseUrl: server.url.origin, apiKey: "test" } },
        models: { chat: { provider: "mock", model: "test" } },
      });
      await withLens("chat", req, () =>
        chatPi(router, req, "chat", async () => ({ ok: true, errandId: "err-1", status: "queued" })),
      );
      const parent = readLens()[0];
      expect(parent.calls).toHaveLength(2);
      expect(parent.calls[0].decisions[0]).toMatchObject({ name: "phone_task", status: "queued" });
      expect(parent.calls[1].parts.some((p) => p.kind === "工具结果")).toBeTrue();
      await withLens("engine", { task: "采集最近7篇笔记", errand: "err-1" }, async () => {
        lensRequest(
          { model: "engine", messages: [{ role: "user", content: "当前子目标：查看数据" }] },
          "openai-completions",
        )!.finish("stop", "ok");
        lensEvent("GuardDecided", "block");
        lensEvent("RunFinished", "fail");
      });
      await withLens(
        "chat",
        {
          messages: [...req.messages, { role: "user", text: "（系统通知）已经完成" }],
          wake: { completed: [], ended: ["err-1"] },
        },
        async () => {
          const request = lensRequest({ model: "test", messages: [] }, "openai-completions")!;
          request.decision("next", "phone_task", { goal: "继续采集" });
          request.finish("toolUse");
          lensResult("next", { errandId: "err-2" }, false);
        },
      );
      await withLens("engine", { task: "继续采集", errand: "err-2" }, async () => {
        lensEvent("RunFinished", "success");
      });
      const records = readLens();
      expect(records.find((r) => r.wake)?.question).toBe(req.messages[0].text);
      const detail = await lensApi(false, { op: "show", id: records.find((r) => r.outcome === "fail")!.id });
      if (!("run" in detail) || !detail.run) throw Error("缺少详情");
      expect(detail.run.question).toBe(req.messages[0].text);
      expect(detail.analysis.firstDrift).toBe(1);
      expect(detail.run.events.map((e) => e.status)).toEqual(["block", "fail"]);
      expect(detail.chain).toHaveLength(4);
      const next = await lensApi(false, { op: "show", id: records.find((r) => r.outcome === "success")!.id });
      if (!("run" in next) || !next.run) throw Error("续办缺少原话");
      expect(next.run.question).toBe(req.messages[0].text);
      const { judge } = await import("./lens-lab");
      const evidence: string[] = [];
      await judge(
        detail.run,
        async (body) => {
          evidence.push(body.messages.at(-1).content);
          return { text: "评审", ms: 2, decisions: [] };
        },
        false,
        records,
      );
      expect(evidence[0]).not.toContain("GuardDecided");
      expect(evidence[1]).toContain("GuardDecided");
      expect(evidence[1]).toContain("继续采集");
      await lensApi(false, { op: "clear" });
      expect(readLens()).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  }));

test("模型评审先提取原话再看轨迹，实验保留两组输出并能再次打开后审核", () =>
  isolated(async () => {
    const { lensApi } = await import("./lens-api");
    const { lensRequest, withLens } = await import("../../../shared/lens");
    const previous = process.env.LOOP_SETTINGS;
    const requests: any[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json();
        requests.push(body);
        if (requests.length === 6) return Response.json({}, { status: 503 });
        if (requests.length === 7) await lensApi(false, { op: "clear" });
        return Response.json({
          choices: [{ message: { content: "审查完成" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 88, completion_tokens: 4 },
        });
      },
    });
    try {
      process.env.LOOP_SETTINGS = join(process.env.LOOP_LENS_DIR!, "settings.json");
      await Bun.write(
        process.env.LOOP_SETTINGS,
        JSON.stringify({
          providers: { mock: { baseUrl: server.url.origin, apiKey: "test" } },
          models: { chat: { provider: "mock", model: "mock" } },
        }),
      );
      configureLens("deep");
      await withLens("chat", params, async () => {
        lensRequest(
          {
            model: "mock",
            messages: [{ role: "user", content: question }],
            tools: [{ type: "function", function: { name: "phone_task" } }],
          },
          "openai-completions",
        )!.finish("stop", "原始回答");
      });
      const id = readLens()[0].id;
      const target = { cap: "chat", model: "mock", provider: "mock" };
      await lensApi(false, { op: "judge", id, ...target });
      expect(requests[0].messages.at(-1).content).not.toContain("原始回答");
      expect(requests[1].messages.at(-1).content).toContain("原始回答");
      const comparison = await lensApi(false, {
        op: "compare",
        ids: [id],
        index: 0,
        repeats: 1,
        change: { remove: ["phone_task"], edits: {} },
        ...target,
      });
      expect(requests[2].tools).toHaveLength(1);
      expect(requests[3].tools).toBeUndefined();
      if (!("results" in comparison) || !comparison.results) throw Error("缺少对照");
      const trial = comparison.results[0].trial;
      await lensApi(false, { op: "review", id, trial, status: "通过", note: "标题齐全" });
      const saved = await lensApi(false, { op: "show", id });
      if (!("run" in saved) || !saved.run) throw Error("缺少历史");
      expect(saved.run.experiments?.at(-1)).toMatchObject({ trial, status: "通过", note: "标题齐全", model: "mock" });
      expect(saved.run.experiments?.at(-1)?.results).toMatchObject({
        variant: { results: [{ input: 88, text: "审查完成" }] },
      });
      const retry = {
        op: "compare",
        ids: [id],
        index: 0,
        repeats: 2,
        change: { remove: ["phone_task"], edits: {} },
        ...target,
      };
      await expect(lensApi(false, retry)).rejects.toThrow("503");
      expect(readLens()[0].experiments?.at(-1)?.results).toMatchObject({
        incomplete: true,
        steps: [{ side: "baseline", number: 1 }],
      });
      await expect(lensApi(false, retry)).rejects.toThrow("清除");
      expect(requests).toHaveLength(7);
    } finally {
      server.stop(true);
      if (previous) process.env.LOOP_SETTINGS = previous;
      else delete process.env.LOOP_SETTINGS;
    }
  }));

test("固定快照只切模型，保护环境与工具结果，过期配置和中断报告拒绝通过", () =>
  isolated(async () => {
    const { lensApi } = await import("./lens-api");
    const { lensPublicRoute, lensRequest, withLens } = await import("../../../shared/lens");
    const previous = process.env.LOOP_SETTINGS;
    const originalOrigin = process.env.LOOP_EVOLUTION_ORIGIN,
      originalToken = process.env.LOOP_EVOLUTION_ADMIN_TOKEN;
    const bundle = "bnd-0123456789abcdef",
      candidate = "cloud.flow.0123456789ab";
    let correlated = false;
    const requests: any[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "GET") {
          expect(new URL(req.url).pathname).toBe("/v1/evolution/admin/overview");
          expect(await req.text()).toBe("");
          return Response.json({
            actor: { role: "viewer" },
            counts: {},
            versions: [],
            issues: [],
            audit: [],
            candidates: [],
            releases: [
              {
                entries: [],
                bundleId: bundle,
                candidates: correlated ? [candidate] : [],
                digest: "a".repeat(64),
                comparison: {
                  mode: "device",
                  reportId: "eval-device-test",
                  dataset: "set-0123456789abcdef",
                  passed: true,
                  failedChecks: [],
                  baseline: { passed: 1 },
                  candidate: { runs: 2, passed: 2 },
                },
              },
            ],
          });
        }
        const body = await req.json();
        requests.push(body);
        if (requests.length === 6) return new Response(null, { status: 503 });
        return Response.json({
          choices: [{ message: { content: body.model }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        });
      },
    });
    try {
      process.env.LOOP_SETTINGS = join(process.env.LOOP_LENS_DIR!, "settings.json");
      const configure = async (baseUrl: string, protocol = "openai") => {
        await Bun.write(
          process.env.LOOP_SETTINGS!,
          JSON.stringify({
            providers: { mock: { baseUrl, apiKey: "test" } },
            models: {
              chat: { provider: "mock", model: "baseline", price: { input: 1, output: 2 } },
              reply: { provider: "mock", model: "candidate", protocol },
            },
          }),
        );
        const list = await lensApi(false, { op: "list" });
        if (!("targets" in list) || list.targets?.length !== 2) throw Error("缺少评测配置");
        return { baseline: list.targets[0], candidate: list.targets[1] };
      };
      configureLens("deep");
      const messages = [
        { role: "user", content: question },
        { role: "tool", tool_call_id: "id-1", content: "原工具结果" },
      ];
      await withLens(
        "engine",
        { trace: "test-run", environment: { device: "private-device", version: "9.49.0" } },
        async () => {
          lensRequest({ model: "original", messages, temperature: 0.2 }, "openai-completions")!.finish("stop", "done");
          lensPublicRoute(bundle, candidate);
          lensPublicRoute(bundle, candidate);
          lensPublicRoute(bundle, "private-id");
        },
      );
      const { id } = readLens()[0];
      const pair = { op: "freeze", ids: [id], index: 0, repeats: 2, ...(await configure(server.url.origin)) };
      const frozen = await lensApi(false, pair);
      if (!("snapshots" in frozen) || !frozen.snapshots) throw Error("无法预览");
      expect(frozen.snapshots[0].environment).toMatch(/^[a-f0-9]{16}$/);
      expect(JSON.stringify(frozen)).not.toContain("private-device");
      const run = { ...pair, op: "models", dataset: frozen.dataset };
      await expect(lensApi(false, { ...run, repeats: 1 })).rejects.toThrow("重新预览");
      await expect(lensApi(false, { ...run, change: { remove: ["tool"] } })).rejects.toThrow("无效");
      await expect(lensApi(false, { ...run, ids: [id, id] })).rejects.toThrow("重复");
      await expect(lensApi(true, run)).rejects.toThrow("示例");
      await expect(lensApi(false, { ...pair, ...(await configure(server.url.origin, "anthropic")) })).rejects.toThrow(
        "同协议",
      );
      await configure(server.url.origin + "/other");
      await expect(lensApi(false, run)).rejects.toThrow("配置已变化");
      expect(requests).toHaveLength(0);
      await configure(server.url.origin);
      const response = await lensApi(false, run);
      if (!("results" in response) || !response.results) throw Error("缺少对照");
      expect(requests.map((req) => req.model)).toEqual(["baseline", "candidate", "candidate", "baseline"]);
      for (const { model, ...payload } of requests)
        expect(payload).toEqual({ messages, temperature: 0.2, stream: false });
      expect(response.results[0].baseline.costCny).toBeCloseTo(0.00024, 7);
      expect(response.results[0].variant.missingCost).toBe(2);
      expect(readLens()[0].experiments?.[0]).toMatchObject({
        dataset: run.dataset,
        model: "baseline",
        candidate: { model: "candidate" },
        snapshot: frozen.snapshots[0].snapshot,
      });
      expect(readLens()[0].publicRoutes).toEqual([{ bundle, candidate }]);
      process.env.LOOP_EVOLUTION_ORIGIN = server.url.origin;
      process.env.LOOP_EVOLUTION_ADMIN_TOKEN = crypto.randomUUID();
      const link = { op: "regression", id, trial: response.results[0].trial };
      await expect(lensApi(false, link)).rejects.toThrow("尚无匹配");
      correlated = true;
      await lensApi(false, link);
      expect(readLens()[0].experiments?.[0].regression).toMatchObject({ bundle, candidate, pairs: 2, passed: true });
      await expect(lensApi(false, run)).rejects.toThrow("503");
      const partial = readLens()[0].experiments!.at(-1)!;
      expect(partial.results).toMatchObject({ incomplete: true, steps: [{ side: "baseline" }] });
      await expect(
        lensApi(false, { op: "review", id, trial: partial.trial, status: "通过", note: "失败的实验" }),
      ).rejects.toThrow("未完成");
    } finally {
      if (originalOrigin) process.env.LOOP_EVOLUTION_ORIGIN = originalOrigin;
      else delete process.env.LOOP_EVOLUTION_ORIGIN;
      if (originalToken) process.env.LOOP_EVOLUTION_ADMIN_TOKEN = originalToken;
      else delete process.env.LOOP_EVOLUTION_ADMIN_TOKEN;
      server.stop(true);
      if (previous) process.env.LOOP_SETTINGS = previous;
      else delete process.env.LOOP_SETTINGS;
    }
  }));

test("AI SDK 多步流保持每轮用量、工具结果与最终正文对应", () =>
  isolated(async () => {
    const { collectStream } = await import("../../models/model-stream");
    const { withLens } = await import("../../../shared/lens");
    const { tool, isStepCount } = await import("ai");
    const { z } = await import("zod");
    configureLens("deep");
    let turn = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const first = ++turn === 1;
        const tool_calls = [
          { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } },
        ];
        const frame = {
          id: "test",
          model: "mock",
          created: 1,
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: first ? { role: "assistant", tool_calls } : { role: "assistant", content: "结果" },
              finish_reason: first ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: turn * 10, completion_tokens: 5 },
        };
        return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const router = new Router({
        providers: { mock: { baseUrl: server.url.origin, apiKey: "test" } },
        models: { chat: { provider: "mock", model: "mock" } },
      });
      await withLens("chat", params, () =>
        collectStream({
          model: router.model("chat").model,
          prompt: question,
          tools: { lookup: tool({ inputSchema: z.object({}), execute: async () => ({ value: 23 }) }) },
          stopWhen: isStepCount(2),
        }),
      );
      const calls = readLens()[0].calls;
      expect(calls.map((c) => c.input)).toEqual([10, 20]);
      expect(calls[0].decisions[0]).toMatchObject({ name: "lookup", result: { value: 23 } });
      expect(calls[1].text).toBe("结果");
    } finally {
      server.stop(true);
    }
  }));

test("工具结果中嵌套的凭证、附件、推理块在落盘前移除，统计可观测字数与重试状态", () =>
  isolated(async () => {
    const { withLens, lensRequest } = await import("../../../shared/lens");
    configureLens("deep");
    const privateValue = "do-not-store";
    const payload = {
      model: "mock",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: privateValue },
            { type: "text", text: "分析结果" },
          ],
        },
        {
          role: "tool",
          content: JSON.stringify({ apiKey: privateValue, screenshot: privateValue, text: "有用的证据" }),
        },
        { role: "user", content: [{ type: "image_url", image_url: { url: privateValue } }] },
      ],
    };
    await withLens("chat", params, async () => {
      lensRequest(payload, "openai-completions")!.finish("length");
      lensRequest(payload, "openai-completions")!.finish("stop", "完成");
    });
    const run = readLens()[0];
    expect(run.calls.map((c) => c.stop)).toEqual(["length", "stop"]);
    expect(JSON.stringify(run)).not.toContain(privateValue);
    expect(run.calls[0].body?.messages[0].content).toEqual([{ type: "text", text: "分析结果" }]);
    expect(JSON.stringify(run)).toContain("有用的证据");
  }));

test("同一 RPC 内并发工具结果按调用编号回填，过期深度文件不挤掉统计", () =>
  isolated(async () => {
    const { lensRequest, lensResult, withLens } = await import("../../../shared/lens");
    const { writeFileSync, truncateSync, existsSync } = await import("node:fs");
    configureLens("deep");
    await withLens("chat", params, async () => {
      for (const id of ["a", "b"]) {
        const item = lensRequest({ model: "test", messages: [] }, "openai-completions")!;
        item.decision(id, "get_phone", {});
        item.finish("toolUse");
      }
      lensResult("a", { value: "A" }, false);
      lensResult("b", { value: "B" }, false);
    });
    expect(readLens()[0].calls.map((c) => c.decisions[0].result)).toEqual([{ value: "A" }, { value: "B" }]);
    const file = (days: number, kind: string) =>
      join(process.env.LOOP_LENS_DIR!, [Date.now() - days * 86400_000, crypto.randomUUID(), kind].join("-") + ".jsonl");
    const old = file(2, "deep"),
      valid = file(3, "stats");
    writeFileSync(old, "");
    truncateSync(old, 49 * 1024 ** 2);
    writeFileSync(valid, "{}");
    readLens();
    expect(existsSync(old)).toBeFalse();
    expect(existsSync(valid)).toBeTrue();
  }));

test("Lens separates tool results, changing screens, matched retries and unfinished requests", async () => {
  const { inspectRun } = await import("./lens-analysis");
  const part = { kind: "工具结果", id: "tool 1", chars: 801, rev: "x" };
  const call = {
    at: Date.now(),
    id: "a",
    model: "model",
    role: "execution_decision",
    protocol: "openai",
    stop: "length",
    body: { max_completion_tokens: 1024 },
    output: 1024,
    chars: 3699,
    parts: [part, { ...part, id: "tool 2" }],
    tools: [],
    decisions: [],
  };
  const next = { ...call, id: "b", stop: "stop", body: { max_completion_tokens: 2048 } };
  const run = {
    at: call.at,
    id: "r",
    method: "engine",
    mode: "deep" as const,
    links: [],
    events: [],
    calls: [call, next],
  };
  const findings = inspectRun(run).findings;
  expect(findings.some((f) => f.code === "truncated-recovered" && f.evidence.includes("2048"))).toBeTrue();
  expect(findings.some((f) => f.code === "duplicate-results" && f.evidence.includes("tool 1"))).toBeTrue();
  const screen = {
    ...next,
    chars: 5485,
    parts: [{ ...part, kind: "屏幕元素", id: "屏幕元素", rev: "y", chars: 1830 }],
  };
  const changed = inspectRun({ ...run, calls: [call, screen] }).findings;
  expect(changed.some((f) => f.code === "truncated")).toBeTrue();
  expect(changed.some((f) => f.code === "screen-growth" && f.evidence.includes("48%"))).toBeTrue();
  const pending = { ...run, calls: [{ ...call, stop: "pending" }] };
  expect(inspectRun(pending).findings.some((f) => f.code === "incomplete")).toBeFalse();
  expect(inspectRun({ ...pending, outcome: "结束" }).findings.some((f) => f.code === "incomplete")).toBeTrue();
  expect(
    inspectRun({ ...run, calls: [{ ...call, stop: "network" }] }).findings.some((f) => f.code === "incomplete"),
  ).toBeTrue();
});
