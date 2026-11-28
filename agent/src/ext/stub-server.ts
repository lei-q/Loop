/** A tiny MCP server over stdio for the tests (not shipped): a few tools, and ways to misbehave. */
const tools = [
  { name: "echo", description: "Say it back", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "write_note", description: "Save a note", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "delete_all", description: "Delete everything", inputSchema: { type: "object", properties: {} }, annotations: { destructiveHint: true } },
  { name: "crash", description: "Exit while answering", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "fail", description: "Report an error", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "pid", description: "Show this server's process id", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "env", description: "Show an environment variable", inputSchema: { type: "object", properties: { name: { type: "string" } } }, annotations: { readOnlyHint: true } },
];
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools } });
    else if (m.method === "tools/call") {
      const { name, arguments: a } = m.params;
      if (name === "crash") process.exit(1);
      const text = name === "echo" ? String(a?.text ?? "") : name === "pid" ? String(process.pid) : name === "env" ? String(process.env[a?.name] ?? "(unset)") : name === "write_note" ? "saved" : name === "delete_all" ? "deleted" : "oops";
      send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text }], isError: name === "fail" } });
    } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
});
