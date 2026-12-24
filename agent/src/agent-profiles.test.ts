import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { agentRoutingHint, filterProfileLocalTools, filterProfileMcp, filterProfileSkills, getAgentProfile, recommendAgentProfiles, specialistAgentIds, validateAgentProfiles } from "../planner/agent-profiles";
import { buildChatSystem, buildSpecialistPrompt, CHAT_SYSTEM, CHAT_SYSTEM_PI, SPECIALIST_SYSTEM, type ChatRequest } from "../planner/chat";
import { makeGuard } from "../mcp/tools";

describe("built-in agent profiles", () => {
  test("keeps the main Loop profile delegable", () => {
    const profile = getAgentProfile("loop");
    expect(profile.canDelegate).toBe(true);
    expect(profile.pluginIds).toContain("*");
    expect(profile.mcpServers).toContain("*");
  });

  test("filters skills and MCP servers for a specialist", () => {
    const profile = getAgentProfile("content");
    expect(filterProfileSkills([
      { id: "content.topic" },
      { id: "xhs-copy" },
      { id: "operations.plan" },
      { id: "write-doc" },
    ], profile).map((x) => x.id)).toEqual(["content.topic", "xhs-copy", "write-doc"]);

    expect(filterProfileMcp<{ servers: Record<string, unknown>; always: { server: string; tool: string }[] }>({ servers: { search: {}, sheets: {} }, always: [{ server: "search", tool: "read" }] }, profile)).toEqual({ servers: {}, always: [] });
    expect(filterProfileMcp<{ servers: Record<string, unknown> }>({ servers: { "content-tools_search": {}, "other_search": {} } }, { ...profile, pluginIds: ["content-tools"] })).toEqual({ servers: { "content-tools_search": {} } });
    expect(filterProfileLocalTools(["get_account", "phone_task", "files_read"], profile)).toEqual(["get_account"]);
    expect(validateAgentProfiles([{ ...profile, localTools: ["phone_task"] }]).some((error) => error.includes("专业 Agent 包含不可读或未知工具"))).toBe(true);
    expect(filterProfileSkills([{ id: "contentious.topic" }, { id: "content.topic" }], profile).map((x) => x.id)).toEqual(["content.topic"]);
    expect(filterProfileSkills([
      { id: "plugin:content-kit:copy" },
      { id: "plugin:other-kit:copy" },
    ], { ...profile, pluginIds: ["content-kit"] }).map((x) => x.id)).toEqual(["plugin:content-kit:copy"]);
  });

  test("built-in Skill bindings match the repository's real Skill ids", () => {
    const ids = ["ai", "general"].flatMap(group => {
      const root = join(import.meta.dir, "../../skills", group);
      return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
        if (entry.isFile() && entry.name.endsWith(".md")) return [entry.name.slice(0, -3)];
        if (entry.isDirectory() && readdirSync(join(root, entry.name), { withFileTypes: true }).some((child) => child.name === "SKILL.md")) return [entry.name];
        return [];
      });
    });
    for (const id of ["xhs-copy", "review", "write-doc", "web-search", "dynamic-ui"]) {
      expect(ids).toContain(id);
    }
    for (const profileId of ["content", "operations", "analytics", "design", "research", "publishing"] as const) {
      const profile = getAgentProfile(profileId);
      expect(filterProfileSkills(ids.map((id) => ({ id })), profile).length).toBeGreaterThan(0);
    }
  });

  test("unknown profile falls back to Loop", () => {
    expect(getAgentProfile("missing").id).toBe("loop");
    expect(specialistAgentIds()).toEqual(["content", "operations", "analytics", "design", "research", "publishing"]);
    expect(validateAgentProfiles()).toEqual([]);
  });

  test("specialist context is distinct and its local tools stay read-only", () => {
    const request: ChatRequest = {
      agent: { id: "content", depth: 1 },
      messages: [{ role: "user", text: "准备选题" }],
      context: "账号资料",
      skills: [],
      accounts: [],
    };
    expect(buildChatSystem(request)).toContain("你是内容专业 Agent");
    expect(SPECIALIST_SYSTEM).not.toContain("phone_task");
    expect(getAgentProfile("content").localTools).toContain("get_account");
    expect(getAgentProfile("content").localTools).not.toContain("phone_task");
    expect(getAgentProfile("content").canDelegate).toBe(false);
    expect(getAgentProfile("content").webTools).toBe(false);
    expect(getAgentProfile("operations").webTools).toBe(true);
    expect(buildSpecialistPrompt(request)).toContain("委派任务：");
    expect(buildSpecialistPrompt(request)).not.toContain("可用流程");
    expect(CHAT_SYSTEM).toContain("delegate_agent");
    expect(CHAT_SYSTEM_PI).toContain("delegate_agent");
  });

  test("keeps routing hints deterministic and bounded", () => {
    expect(recommendAgentProfiles("分析小红书数据并设计新的封面").map((item) => item.id)).toEqual(["analytics", "design"]);
    expect(agentRoutingHint("帮我写一个标题")).toContain("内容助手");
    expect(recommendAgentProfiles("调研竞品")[0].id).toBe("research");
    expect(recommendAgentProfiles("多平台分发")[0].id).toBe("publishing");
    expect(getAgentProfile("publishing").localTools).not.toContain("publish_post");
    expect(recommendAgentProfiles("随便聊聊")).toEqual([]);
  });

  test("specialist MCP access blocks write and exec tools even when configured", async () => {
    const guard = makeGuard(new Map([
      ["mcp__kit__read", { server: "kit", tool: "read", level: "read" }],
      ["mcp__kit__write", { server: "kit", tool: "write", level: "write" }],
    ]), { always: [], readOnly: true });
    expect(await guard.before({ id: "r", name: "mcp__kit__read", args: {} })).toBeUndefined();
    expect(await guard.before({ id: "w", name: "mcp__kit__write", args: {} })).toMatchObject({ block: true });
  });

  test("Loop delegates with the current route and gets a structured result", async () => {
    const core = createFauxCore({});
    const route: any = {
      model: core.getModel(),
      api: { stream: core.stream, streamSimple: core.streamSimple },
      apiKey: "k",
      route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } },
    };
    let specialistSystem = "";
    let specialistTools: string[] = [];
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate_agent", { agent: "content", task: "为账号准备两个选题，并标出依据" })], { stopReason: "toolUse" }),
      (ctx: any) => {
        specialistSystem = ctx.messages?.[0]?.content ?? "";
        specialistTools = (ctx.messages?.[0]?.toolsAdded ?? []).map((tool: any) => tool.name);
        return fauxAssistantMessage("选题一和选题二，依据见账号历史表现。\n");
      },
      fauxAssistantMessage("我已经让内容助手完成了选题，结果如下。"),
    ]);
    const request: ChatRequest = {
      agent: { id: "loop", depth: 0 },
      messages: [{ role: "user", text: "帮我准备两个选题" }],
      context: "账号资料和历史表现已在此处提供",
      skills: [],
      accounts: [{ id: "a1", handle: "@树语" }],
      phones: [{ id: "p1", name: "生活机" }],
      skillCatalog: [
        { id: "xhs-copy", name: "小红书文案", description: "写文案" },
        { id: "web-search", name: "网页搜索", description: "搜索网页" },
      ],
    };
    const result: any = await chatPiForTest(request, route);
    expect(result.text).toContain("内容建议");
    expect(specialistSystem).toContain("内容专业 Agent");
    expect(specialistSystem).toContain("xhs-copy");
    expect(specialistSystem).not.toContain("web-search");
    expect(specialistTools).toContain("get_account");
    expect(specialistTools).toContain("use_skill");
    expect(specialistTools).not.toContain("phone_task");
    expect(specialistTools).not.toContain("delegate_agent");
    expect(specialistTools).not.toContain("web_search");
    expect(result.delegations?.[0]).toMatchObject({ agent: "content", status: "completed" });
    expect(result.trace.delegations?.[0]).toMatchObject({ agent: "content", status: "completed" });
  });

  test("specialist Skill loading cannot add tools outside its Profile", async () => {
    const core = createFauxCore({});
    const route: any = {
      model: core.getModel(),
      api: { stream: core.stream, streamSimple: core.streamSimple },
      apiKey: "k",
      route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } },
    };
    let dynamicTools: string[] = [];
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate_agent", { agent: "content", task: "读取一个内容技能并完成任务" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("use_skill", { id: "xhs-copy" })], { stopReason: "toolUse" }),
      (ctx: any) => {
        dynamicTools = (ctx.messages?.[0]?.toolsAdded ?? []).map((tool: any) => tool.name);
        return fauxAssistantMessage("已读取允许的内容技能。");
      },
      fauxAssistantMessage("任务已完成。"),
    ]);
    const host = async (name: string) => name === "skill"
      ? { name: "小红书文案", instructions: "写文案", tools: ["phone_task", "web_search"], files: [] }
      : {};
    const result: any = await chatPiForTest({
      agent: { id: "loop", depth: 0 },
      messages: [{ role: "user", text: "读取内容技能" }],
      context: "账号资料",
      skills: [],
      accounts: [],
      skillCatalog: [{ id: "xhs-copy", name: "小红书文案", description: "写文案" }],
    }, route, host);
    expect(result.delegations?.[0]).toMatchObject({ agent: "content", status: "completed" });
    expect(dynamicTools).not.toContain("phone_task");
    expect(dynamicTools).not.toContain("web_search");
  });

  test("parallel delegation returns two bounded specialist reports", async () => {
    const core = createFauxCore({});
    const route: any = {
      model: core.getModel(),
      api: { stream: core.stream, streamSimple: core.streamSimple },
      apiKey: "k",
      route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } },
    };
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate_agents", { tasks: [
        { agent: "content", task: "给我两个选题" },
        { agent: "analytics", task: "分析最近数据" },
      ] })], { stopReason: "toolUse" }),
      fauxAssistantMessage(JSON.stringify({ summary: "两个选题", evidence: [], uncertainties: [], recommendations: [], deliverables: ["选题一", "选题二"] })),
      fauxAssistantMessage(JSON.stringify({ summary: "数据稳定", evidence: ["样本期完整"], uncertainties: [], recommendations: [], deliverables: null })),
      fauxAssistantMessage("我已合并两个方向。"),
    ]);
    const result: any = await chatPiForTest({
      agent: { id: "loop", depth: 0 },
      messages: [{ role: "user", text: "同时准备选题和数据判断" }],
      context: "账号资料和最近数据",
      skills: [],
      accounts: [],
    }, route);
    expect(result.text).toContain("合并两个方向");
    expect(result.delegations).toHaveLength(2);
    expect(result.delegations.every((item: any) => item.status === "completed" && item.structured === true)).toBe(true);
    expect(result.delegations.every((item: any) => item.parentRunId && item.childRunId && item.childTrace)).toBe(true);
  });
});

async function chatPiForTest(request: ChatRequest, route: any, host: any = async () => ({})) {
  const { chatPi } = await import("../planner/chat");
  return chatPi({} as any, request, "chat", host, undefined, route);
}
