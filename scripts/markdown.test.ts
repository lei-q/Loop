import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../src/loop/ui/Markdown";
import { formattedReply, replyBody } from "../src/loop/replyBlocks";

function html(text: string, props: Record<string, unknown> = {}) {
  return renderToStaticMarkup(React.createElement(Markdown, { text, chat: true, ...props }));
}

test("renders safe Markdown blocks used by chat history and streams", () => {
  const output = html([
    "# 发布检查",
    "",
    "**结论**：可以发布。",
    "",
    "- 已核对 `标题`",
    "- [x] 已保存",
    "",
    "| 项目 | 状态 |",
    "| --- | :---: |",
    "| 图片 | 通过 |",
    "",
    "```ts",
    "const value = `<not-html>`;",
    "```",
    "",
    "> 需要保留原文",
  ].join("\n"));
  expect(output).toContain('<h3 class="md-h">发布检查</h3>');
  expect(output).toContain('class="md-note key"');
  expect(output).toContain('class="md-table"');
  expect(output).toContain('class="md-code"');
  expect(output).toContain("&lt;not-html&gt;");
  expect(output).toContain('<input type="checkbox" disabled="" checked=""/>');
  expect(output).not.toContain("<script");
});

test("keeps safe images and external links, rejects executable destinations", () => {
  const output = html([
    "![内嵌图](data:image/png;base64,AA==)",
    "![远程图](https://cdn.example.com/a.png)",
    "![脚本图](javascript:alert(1))",
    "[安全链接](https://example.com/a)",
    "[文件链接](file:///tmp/a)",
  ].join("\n\n"));
  expect(output).toContain('class="md-image" src="data:image/png;base64,AA=="');
  expect(output).toContain('class="md-image" src="https://cdn.example.com/a.png"');
  expect(output).toContain("脚本图（未加载）");
  expect(output).toContain('href="https://example.com/a"');
  expect(output).not.toContain('href="file:');
  expect(output).not.toContain('javascript:');
});

test("does not flatten formatted replies or expose incomplete post markers", () => {
  const formatted = "## 结果\n\n| 项目 | 值 |\n| --- | --- |\n| A | 1 |";
  expect(formattedReply(formatted)).toBe(true);
  expect(replyBody(formatted)).toBe(formatted);
  expect(replyBody("第一步，打开页面，然后保存结果。", true)).toBe("第一步，打开页面，然后保存结果。");
  expect(replyBody(":::post\n标题：草稿\n", true)).not.toContain(":::post");
  expect(replyBody("```\n:::post\n标题：原文\n```", true)).toContain(":::post");
});
