import { describe, expect, test } from "bun:test";
import { approvalResponse } from "./task";

describe("Codex approval mapping", () => {
  test("command approval maps Loop decisions", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "once" }, {})).toEqual({ decision: "accept" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "thread" }, {})).toEqual({ decision: "acceptForSession" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "deny" }, {})).toEqual({ decision: "decline" });
  });
  test("permission approval returns a valid profile", () => {
    expect(approvalResponse("item/permissions/requestApproval", { decision: "once" }, { permissions: { network: null, fileSystem: null } })).toMatchObject({ scope: "turn", permissions: { network: null, fileSystem: null } });
    expect(approvalResponse("item/permissions/requestApproval", { decision: "deny" }, { permissions: { network: null, fileSystem: null } })).toMatchObject({ scope: "turn", permissions: { network: null, fileSystem: null } });
  });
});
