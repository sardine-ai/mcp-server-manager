import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  PROJECT_DIR_HEADER,
  refreshGatewayTools,
  rejectRequestSource,
  resolveProjectDir,
  startGateway,
  stopGateway,
} from "../src/services/gateway.service.js";
import { GATEWAY_TOKEN_HEADER, readGatewayToken } from "../src/services/gateway-token.service.js";

const mocks = vi.hoisted(() => ({
  config: {
    reload: vi.fn(),
    getPort: vi.fn(() => 0),
    getSelectionState: vi.fn(() => ({ local: ["cwd"], remote: [] })),
    getLocalServers: vi.fn(() => [] as unknown[]),
    getRemoteServers: vi.fn(() => []),
    getToolFilters: vi.fn(() => ({})),
    getPaths: vi.fn(),
  },
  auth: { reload: vi.fn(), startProactiveRefresh: vi.fn(), stopProactiveRefresh: vi.fn() },
  profiles: {
    reload: vi.fn(),
    list: vi.fn(() => [{ id: "default" }]),
    getProfile: vi.fn(() => ({ servers: [], remoteServers: [] })),
  },
  origins: [] as string[],
}));
vi.mock("../src/services/config.service.js", () => ({ getConfigService: () => mocks.config }));
vi.mock("../src/services/auth.service.js", () => ({ getAuthService: () => mocks.auth }));
vi.mock("../src/services/profile.service.js", () => ({ getProfileService: () => mocks.profiles }));
vi.mock("../src/services/settings.service.js", () => ({ getAllowedOrigins: () => mocks.origins }));

// The gateway keeps its token in the config dir
const gatewayConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-gateway-config-"));
mocks.config.getPaths.mockImplementation(() => ({ configDir: gatewayConfigDir }));

const fixture = path.resolve("tests/fixtures/cwd-server.mjs");
// The gateway starts local servers through a POSIX login shell (`sh -l -c`)
const itLocal = it.skipIf(process.platform === "win32");

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function callCwd(client: Client): Promise<{ cwd: string; pid: number }> {
  const result = await client.callTool({ name: "cwd__cwd", arguments: {} });
  return JSON.parse((result.content as { text: string }[])[0].text);
}

async function waitForExit(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

describe("resolveProjectDir", () => {
  it("returns the first existing absolute folder that is a project", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-resolve-"));
    try {
      expect(resolveProjectDir(["${workspaceFolder}", "relative", dir])).toBe(dir);
      expect(resolveProjectDir([path.join(dir, "missing"), "/", os.homedir()])).toBeUndefined();
      expect(resolveProjectDir([undefined, path.join(dir, ".")])).toBe(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gateway HTTP endpoint", () => {
  let url: string;
  let projectDir: string;
  let authHeaders: Record<string, string>;
  const clients: Client[] = [];

  beforeAll(async () => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-project-"));
    mocks.config.getPort.mockReturnValue(await freePort());
    mocks.config.getLocalServers.mockReturnValue([
      { id: "cwd", name: "cwd", command: process.execPath, args: [fixture] },
    ]);
    const started = await startGateway();
    expect(started).toEqual({ success: true });
    url = `http://localhost:${mocks.config.getPort()}/mcp`;
    authHeaders = { [GATEWAY_TOKEN_HEADER]: readGatewayToken() ?? "" };
  });

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  });

  afterAll(async () => {
    await stopGateway();
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(gatewayConfigDir, { recursive: true, force: true });
  });

  async function connectHttp(headers: Record<string, string> = {}) {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { ...authHeaders, ...headers } },
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    clients.push(client);
    return { client, transport };
  }

  itLocal(
    "runs local servers in the project folder sent by the client, once per project",
    async () => {
      const headers = { [PROJECT_DIR_HEADER]: encodeURIComponent(projectDir) };
      const first = await connectHttp(headers);
      const second = await connectHttp(headers);

      const a = await callCwd(first.client);
      const b = await callCwd(second.client);
      expect(a.cwd).toBe(fs.realpathSync(projectDir));
      expect(b.pid).toBe(a.pid);

      // The project's instance stops when its last session ends
      await first.transport.terminateSession();
      expect((await callCwd(second.client)).pid).toBe(a.pid);
      await second.transport.terminateSession();
      expect(await waitForExit(a.pid)).toBe(true);
    }
  );

  itLocal("keeps the daemon's shared instance for sessions without a project", async () => {
    const plain = await connectHttp();
    const invalid = await connectHttp({ [PROJECT_DIR_HEADER]: "%E0%A4%A" });
    const daemon = await callCwd(plain.client);
    expect(daemon.cwd).toBe(fs.realpathSync(process.cwd()));
    expect((await callCwd(invalid.client)).pid).toBe(daemon.pid);
    const names = (await plain.client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(["cwd__cwd", "cwd__shared_only"]);
  });

  itLocal("switches a project session to the tools its project's instance offers", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-tools-"));
    fs.writeFileSync(path.join(project, ".fixture-project"), "");
    try {
      const { client } = await connectHttp({ [PROJECT_DIR_HEADER]: encodeURIComponent(project) });
      const changed = new Promise<void>((resolve) =>
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve())
      );
      // Shared tools until the project's instance has started, then a list_changed
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
        "cwd__shared_only"
      );
      await changed;
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        "cwd__cwd",
        "cwd__project_only",
      ]);
      expect(await client.callTool({ name: "cwd__project_only", arguments: {} })).toMatchObject({
        content: [{ text: "project" }],
      });

      // A tool listed before the switch gets an explanation, not "Unknown tool"
      const stale = await client.callTool({ name: "cwd__shared_only", arguments: {} });
      expect(stale.isError).toBe(true);
      expect((stale.content as { text: string }[])[0].text).toBe(
        `cwd__shared_only is not available in ${project}: cwd does not offer it there. Reload the tool list for this project's tools.`
      );
      expect((await client.callTool({ name: "cwd__nope", arguments: {} })).content).toMatchObject([
        { text: "Unknown tool: cwd__nope" },
      ]);

      // Disabling a tool hides it from project sessions too
      mocks.config.getToolFilters.mockReturnValue({ cwd: { disabledTools: ["project_only"] } });
      await refreshGatewayTools("test");
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["cwd__cwd"]);
    } finally {
      mocks.config.getToolFilters.mockReturnValue({});
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  itLocal("passes the folder a client starts `mcpsm bridge` in, and its tool changes", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-bridge-"));
    fs.writeFileSync(path.join(project, ".fixture-project"), "");
    // The bridge reads the gateway address from its own config; the target only names a profile
    const configDir = path.join(project, ".mcpsm");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({ servers: [], remoteServers: [], port: mocks.config.getPort() })
    );
    // The bridge authenticates with the token in the config dir it is pointed at
    fs.copyFileSync(
      path.join(gatewayConfigDir, "gateway-token.json"),
      path.join(configDir, "gateway-token.json")
    );
    const tsx = pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", tsx, path.resolve("src/cli/index.ts"), "bridge", url],
      cwd: project,
      env: { ...process.env, MCP_MANAGER_CONFIG_DIR: configDir } as Record<string, string>,
    });
    const client = new Client({ name: "bridge-test", version: "1.0.0" });
    const changed = new Promise<void>((resolve) =>
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve())
    );
    try {
      await client.connect(transport);
      await changed;
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
        "cwd__project_only"
      );

      const { cwd, pid } = await callCwd(client);
      expect(cwd).toBe(fs.realpathSync(project));

      // Closing the client ends the bridge, which ends the gateway session
      await client.close();
      expect(await waitForExit(pid)).toBe(true);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  const initialize = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "raw", version: "1.0.0" },
    },
  });

  // node:http, because fetch does not let callers set Host
  function send(
    method: string,
    headers: Record<string, string>,
    { authenticated = true, path = "/mcp" }: { authenticated?: boolean; path?: string } = {}
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
    const token = authenticated ? authHeaders : {};
    const { port } = new URL(url);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...token,
            ...headers,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
        }
      );
      req.on("error", reject);
      req.end(method === "POST" ? initialize : undefined);
    });
  }

  describe("gateway token", () => {
    it("rejects a request without the stored token, or with a different one", async () => {
      const missing = await send("POST", { host: "127.0.0.1" }, { authenticated: false });
      expect(missing.status).toBe(401);
      // A challenge would make MCP clients start OAuth discovery against the gateway
      expect(missing.headers["www-authenticate"]).toBeUndefined();

      const wrong = await send("POST", { host: "127.0.0.1", [GATEWAY_TOKEN_HEADER]: "wrong" });
      expect(wrong.status).toBe(401);

      expect((await send("POST", { host: "127.0.0.1" })).status).toBe(200);
    });

    it("checks the token before the session and the profile are looked at", async () => {
      const unknownSession = await send(
        "POST",
        { host: "127.0.0.1", "mcp-session-id": "no-such-session" },
        { authenticated: false }
      );
      expect(unknownSession.status).toBe(401);

      const unknownProfile = await send(
        "POST",
        { host: "127.0.0.1" },
        { authenticated: false, path: "/mcp/no-such-profile" }
      );
      expect(unknownProfile.status).toBe(401);
    });

    it("checks the token on every request of an established session", async () => {
      const { transport } = await connectHttp();
      const sessionId = transport.sessionId;
      if (!sessionId) throw new Error("Session was not initialized");

      const withoutToken = await send(
        "POST",
        { host: "127.0.0.1", "mcp-session-id": sessionId },
        { authenticated: false }
      );
      expect(withoutToken.status).toBe(401);
    });

    it("keeps the health check and CORS preflight open", async () => {
      const health = await fetch(new URL("/health", url));
      expect(health.status).toBe(200);
      const body = (await health.json()) as { tokenFingerprint?: string };
      expect(body.tokenFingerprint).toMatch(/^[0-9a-f]{32}$/);
      expect((await send("OPTIONS", { host: "127.0.0.1" }, { authenticated: false })).status).toBe(
        204
      );
    });
  });

  describe("request sources", () => {
    afterEach(() => {
      mocks.origins = [];
    });

    it("rejects web pages whose Origin is not allowlisted", async () => {
      const origin = "https://evil.example";
      for (const method of ["POST", "OPTIONS"]) {
        const res = await send(method, { host: "localhost", origin });
        expect(res.status).toBe(403);
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      }
    });

    it("rejects a non-local Host (DNS rebinding)", async () => {
      expect((await send("POST", { host: "evil.example:8850" })).status).toBe(403);
    });

    it("accepts clients without an Origin, and allowlisted origins with CORS headers", async () => {
      const plain = await send("POST", { host: "127.0.0.1" });
      expect(plain.status).toBe(200);
      expect(plain.headers["access-control-allow-origin"]).toBeUndefined();

      mocks.origins = ["http://localhost:6274"];
      const origin = "http://localhost:6274";
      const preflight = await send("OPTIONS", { host: "localhost", origin });
      expect(preflight.status).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
      const allowed = await send("POST", { host: "localhost", origin });
      expect(allowed.status).toBe(200);
      expect(allowed.headers["access-control-expose-headers"]).toBe("mcp-session-id");
    });

    it("only allows local Host names", () => {
      for (const host of ["localhost:8850", "127.0.0.1:8850", "[::1]:8850", "localhost"]) {
        expect(rejectRequestSource(host)).toBeNull();
      }
      for (const host of [undefined, "", "evil.example", "127.0.0.1.nip.io:8850", "0.0.0.0:8850"]) {
        expect(rejectRequestSource(host)).toMatch(/Host not allowed/);
      }
      expect(rejectRequestSource("localhost", "null")).toMatch(/Origin not allowed/);
    });
  });
});
