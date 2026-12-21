// Minimal stdio MCP server with two tools that declare an output schema. The schema of
// `broken` points at a `$defs` entry it does not contain, so it cannot be compiled (issue #79).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const tools = [
  {
    name: "broken",
    description: "Output schema with an unresolvable $ref",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: { screens: { type: "array", items: { $ref: "#/$defs/ScreenInstance" } } },
    },
  },
  {
    name: "valid",
    description: "Output schema that compiles",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
    },
  },
];

export function createServer() {
  const server = new Server(
    { name: "output-schema-fixture", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    if (request.params.arguments?.textOnly) {
      // A result without structuredContent, as many servers return
      return { content: [{ type: "text", text: "Found 3 screens" }] };
    }
    const structuredContent =
      request.params.name === "broken"
        ? { screens: [{ id: "s1" }] }
        : // `valid` returns what its arguments ask for, to test that validation still runs
          { count: request.params.arguments?.count ?? 1 };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    };
  });
  return server;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  await createServer().connect(new StdioServerTransport());
}
