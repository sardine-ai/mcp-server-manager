import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import net from "net";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startGateway, stopGateway } from "../src/services/gateway.service.js";

const mocks = vi.hoisted(() => ({
  config: {
    reload: vi.fn(),
    getPort: vi.fn(() => 0),
    getSelectionState: vi.fn(() => ({ local: ["schemas"], remote: [] })),
    getLocalServers: vi.fn(() => [] as unknown[]),
    getRemoteServers: vi.fn(() => []),
    getToolFilters: vi.fn(() => ({})),
  },
  auth: { reload: vi.fn(), startProactiveRefresh: vi.fn(), stopProactiveRefresh: vi.fn() },
  profiles: {
    reload: vi.fn(),
    list: vi.fn(() => [{ id: "default" }]),
    getProfile: vi.fn(() => ({ servers: [], remoteServers: [] })),
  },
}));
vi.mock("../src/services/config.service.js", () => ({ getConfigService: () => mocks.config }));
vi.mock("../src/services/auth.service.js", () => ({ getAuthService: () => mocks.auth }));
vi.mock("../src/services/profile.service.js", () => ({ getProfileService: () => mocks.profiles }));
vi.mock("../src/services/settings.service.js", () => ({ getAllowedOrigins: () => [] }));

const fixture = path.resolve("tests/fixtures/output-schema-server.mjs");
// The gateway starts local servers through a POSIX login shell (`sh -l -c`)
const itLocal = it.skipIf(process.platform === "win32");

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("gateway with a tool whose output schema cannot be compiled (#79)", () => {
  let client: Client;

  beforeAll(async () => {
    mocks.config.getPort.mockReturnValue(await freePort());
    mocks.config.getLocalServers.mockReturnValue([
      { id: "schemas", name: "schemas", command: process.execPath, args: [fixture] },
    ]);
    expect(await startGateway()).toEqual({ success: true });
    client = new Client({ name: "test", version: "1.0.0" });
    const url = new URL(`http://localhost:${mocks.config.getPort()}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url));
  });

  afterAll(async () => {
    await client?.close();
    await stopGateway();
  });

  itLocal("still exposes the server's tools, without the unusable schema", async () => {
    // Before the fix the gateway skipped the server, and this list was empty
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["schemas__broken", "schemas__valid"]);
    expect(tools[0]).not.toHaveProperty("outputSchema");
    expect(tools[1].outputSchema).toMatchObject({ required: ["count"] });

    const result = await client.callTool({ name: "schemas__broken", arguments: {} });
    expect(result.structuredContent).toEqual({ screens: [{ id: "s1" }] });

    const text = await client.callTool({ name: "schemas__broken", arguments: { textOnly: true } });
    expect(text.isError).toBeFalsy();
    expect(text.content).toEqual([{ type: "text", text: "Found 3 screens" }]);
  });
});
