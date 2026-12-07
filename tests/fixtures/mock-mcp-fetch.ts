/* global Request, RequestInit, Response */
import { vi } from "vitest";

type Message = {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: { protocolVersion?: string };
};

type Tool = {
  name: string;
  description?: string;
  inputSchema?: { type: "object" };
  annotations?: { readOnlyHint?: boolean };
};

export function mockMcpFetch(
  tools: Tool[] = [],
  respond?: (message: Message) => Response | undefined
) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const message: Message = JSON.parse(String(init?.body));
    const response = respond?.(message);
    if (response) return response;
    if (message.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "test", version: "1.0.0" },
          }
        : { tools: tools.map((tool) => ({ inputSchema: { type: "object" }, ...tool })) };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
      headers: { "content-type": "application/json", "mcp-session-id": "session-1" },
    });
  });
}
