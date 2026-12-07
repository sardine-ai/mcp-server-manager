import fs from "node:fs";
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

if (process.env.PID_FILE) fs.writeFileSync(process.env.PID_FILE, String(process.pid));
if (process.argv[2] !== process.env.EXPECTED_ARGUMENT) process.exit(1);
process.stderr.write("x".repeat(1024 * 1024));

const server = new McpServer({ name: "testing-fixture", version: "1.0.0" });
server.registerTool("literal_args", { description: "Check arguments" }, async () => ({
  content: [{ type: "text", text: "ok" }],
}));
await server.connect(new StdioServerTransport());
