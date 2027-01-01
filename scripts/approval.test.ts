import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalDock } from "../src/loop/ui/Approval";
import type { Approval } from "../src/loop/api";

type Request = Parameters<typeof ApprovalDock>[0]["request"];

function request(cur: Approval): Request {
  return { cur, busy: false, remaining: 0, answer: async () => {}, answerQuestion: async () => {} };
}

test("inline approval keeps all decision scopes and parameter evidence in the reply", () => {
  const html = renderToStaticMarkup(React.createElement(ApprovalDock, { inline: true, request: request({
    id: "approval-1", server: "Files", tool: "write", level: "write", args: '{"path":"report.txt","content":"draft"}',
  }) }));
  expect(html).toContain("approval-inline");
  expect(html).toContain("允许这一次");
  expect(html).toContain("这个话题都允许");
  expect(html).toContain("始终允许");
  expect(html).toContain("不允许");
  expect(html).toContain("report.txt");
  expect(html).toContain('aria-live="polite"');
  expect(html).not.toContain('position: fixed');
});

test("inline computer approval exposes a collapsed detail summary and once/deny actions", () => {
  const html = renderToStaticMarkup(React.createElement(ApprovalDock, { inline: true, request: request({
    id: "approval-2", kind: "computer", server: "Codex", tool: "computer", level: "exec",
    args: JSON.stringify({ command: "ls", cwd: "/workspace/computer_demo" }),
  }) }));
  expect(html).toContain("approval-inline");
  expect(html).toContain("查看操作详情");
  expect(html).toContain("允许这一次");
  expect(html).toContain("不允许");
});
