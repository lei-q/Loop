/** What the user's hooks added to what the model knows this turn. */
export function hookNote(ctx: string[]): string {
  const t = ctx
    .map((c) => c.trim())
    .filter(Boolean)
    .join("\n");
  return t ? `\n\n# 用户设置的 hook 补充的信息\n${t.slice(0, 4000)}` : "";
}

/** What the model should know about the user's MCP tools this turn. */
export function mcpNote(ext: { tools: { name: string }[]; problems: string[] }): string {
  const parts: string[] = [];
  if (ext.tools.length)
    parts.push(
      "用户接入了一些外部工具（名字以 mcp__ 开头，描述前的方括号写着来自哪个服务、是只读/写入/执行）。写入和执行类的调用会先问用户：被拒绝就不要再试，换个办法或说明原因。",
    );
  if (ext.problems.length)
    parts.push(
      `有的外部工具这次没连上（${ext.problems.join("；")}）。用户问到时如实说，并告诉他可以在「设置 → MCP」里检查。`,
    );
  return parts.length ? `\n\n# 外部工具（MCP）\n${parts.join("\n")}` : "";
}

export const chatToolDescriptions = {
  PureShowWidget:
    "在回答旁边展示一个紧凑的动态可视化。widget_code 必须是完整 HTML 片段，LOOP 会在隔离的 sandbox iframe 中渲染。仅在 dynamic-ui 技能判断可视化确实能让回答更清晰时调用。",
  goal_status:
    "报告目标进度。未完成且能继续用 continue，等待已启动任务用 waiting，确实缺少用户输入用 blocked，已核验完成用 done。",
  "use_skill.sdk": "按目录 id 读取运营方法和可用参考文件。",
  "skill_file.sdk": "读取已选技能中的参考文件。",
  propose_action: "直接安排已委托的流程，用 assign 或 plan。只讨论方案时不调用。open 用于打开 Loop 页面。",
  use_skill: "读一个对话技能的说明（id 从「对话技能」里选）。按当前目标和现场选用方法。读取不授权执行，下一步只用实际可用的工具。",
  skill_file:
    "读技能自带的文件（技能说明里提到的 references/…、模板、示例）。id 是技能的 id，path 是 use_skill 返回的 files 里的相对路径。只能读技能目录里的文本文件，一次一个。",
  install_extension:
    "帮用户安装技能、插件或 MCP：source 填链接（GitHub 仓库、.zip、.md 直链）、SKILL.md 的全文，或 MCP 的配置 / 启动命令（比如 npx -y @modelcontextprotocol/server-xxx）。会先把里面有什么、要运行什么给用户看，用户点了允许才装；用户没点就是没装，别说装好了。只在用户明确要装某个东西时用，不要自己找东西来装。",
  set_title: "给新话题起名（4–10 个字），只在话题的第一条消息时用。",
};
