import { describe, expect, test } from "bun:test";
import { approvalResponse, codexThreadConfig, codexThreadStartParams, dynamicToolResponse, execpolicyAmendment } from "./task";
import { codexProviderConfig } from "./app-server";

describe("Codex approval mapping", () => {
  test("command approval maps Loop decisions", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "once" }, {})).toEqual({ decision: "accept" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "thread" }, {})).toEqual({ decision: "acceptForSession" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "deny" }, {})).toEqual({ decision: "decline" });
  });
  test("always uses Codex's exec-policy amendment from availableDecisions array", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, {
      availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["osascript", "-e"] } }, "decline"],
    })).toEqual({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["osascript", "-e"] } } });
  });
  test("always reads the top-level proposedExecpolicyAmendment", () => {
    expect(execpolicyAmendment({ proposedExecpolicyAmendment: ["python3"] })).toEqual(["python3"]);
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, { proposedExecpolicyAmendment: ["python3"] }))
      .toEqual({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["python3"] } } });
  });
  test("always accepts the older object-shaped availableDecisions", () => {
    expect(execpolicyAmendment({ availableDecisions: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["curl"] } } })).toEqual(["curl"]);
  });
  test("always falls back to a session approval when no amendment is offered", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, {})).toEqual({ decision: "acceptForSession" });
  });
  test("file changes never get an execpolicy amendment", () => {
    expect(approvalResponse("item/fileChange/requestApproval", { decision: "always" }, {
      availableDecisions: [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ["x"] } }],
    })).toEqual({ decision: "acceptForSession" });
  });
  test("permission approval returns a valid profile", () => {
    expect(approvalResponse("item/permissions/requestApproval", { decision: "once" }, { permissions: { network: null, fileSystem: null } })).toMatchObject({ scope: "turn", permissions: { network: null, fileSystem: null } });
    expect(approvalResponse("item/permissions/requestApproval", { decision: "deny" }, { permissions: { network: null, fileSystem: null } })).toMatchObject({ scope: "turn", permissions: { network: null, fileSystem: null } });
  });
  test("thread config selects the Loop provider explicitly", () => {
    const cfg = codexProviderConfig({ id: "loop", model: "gpt-6-astra", baseUrl: "https://api.example.com/v1", apiKey: "secret", contextWindow: 100000 });
    expect(codexThreadConfig(cfg, true)).toMatchObject({ model_provider: "loop_loop", model_context_window: 100000, web_search: "disabled", network_access: true });
    expect(codexThreadConfig(cfg, true).model_providers.loop_loop.env_key).toBe("LOOP_CODEX_KEY");
  });
  test("thread start registers read-only web tools unless web research is off", () => {
    const cfg = codexProviderConfig({ id: "loop", model: "gpt-6-astra", baseUrl: "https://api.example.com/v1", apiKey: "secret" });
    const on = codexThreadStartParams({ model: "m", workdir: "/tmp/w", network: false }, cfg) as any;
    expect(on.dynamicTools.map((t: any) => t.name)).toEqual(["web_search", "fetch_page"]);
    expect(on.developerInstructions).toContain("web_search");
    const off = codexThreadStartParams({ model: "m", workdir: "/tmp/w", network: false, webResearch: false }, cfg) as any;
    expect(off.dynamicTools).toBeUndefined();
  });
  test("dynamic tool calls return inputText content items", async () => {
    expect(await dynamicToolResponse("unknown_tool", {})).toMatchObject({ success: false });
    expect(await dynamicToolResponse("fetch_page", { url: "" })).toMatchObject({ success: false });
  });
});
