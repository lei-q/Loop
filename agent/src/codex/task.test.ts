import { describe, expect, test } from "bun:test";
import { approvalResponse, codexThreadConfig } from "./task";
import { codexProviderConfig } from "./app-server";

describe("Codex approval mapping", () => {
  test("command approval maps Loop decisions", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "once" }, {})).toEqual({ decision: "accept" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "thread" }, {})).toEqual({ decision: "acceptForSession" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "deny" }, {})).toEqual({ decision: "decline" });
  });
  test("always uses Codex's exec-policy amendment when offered", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, {
      availableDecisions: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["osascript"] } },
    })).toEqual({ decision: "acceptWithExecpolicyAmendment", execpolicy_amendment: ["osascript"] });
  });
  test("always falls back to a session approval for older Codex", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, {})).toEqual({ decision: "acceptForSession" });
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
});
