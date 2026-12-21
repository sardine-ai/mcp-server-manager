import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { getConfigService, resetConfigService } from "../src/services/config.service.js";
import { TestingService } from "../src/services/testing.service.js";

describe("TestingService with real MCP transports", () => {
  let dir: string;
  let config: ReturnType<typeof getConfigService>;
  let service: TestingService;
  let server: http.Server | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-testing-sdk-"));
    vi.stubEnv("MCP_MANAGER_CONFIG_DIR", dir);
    resetConfigService();
    config = getConfigService(dir);
    service = new TestingService();
  });

  afterEach(async () => {
    server?.closeAllConnections();
    if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    resetConfigService();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function listen(handler: http.RequestListener) {
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  function stopFixture(pidFile: string) {
    if (!fs.existsSync(pidFile)) return;
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }

  it("runs a real stdio server with literal arguments and drains no stderr", async () => {
    const pidFile = path.join(dir, "pid");
    const marker = path.join(dir, "should-not-exist");
    const arg = `spaces; $(touch "${marker}") *.ts`;
    const result = await service.testLocalServer({
      id: "local",
      name: "local",
      command: process.execPath,
      args: [path.resolve("tests/fixtures/testing-server.mjs"), arg],
      env: { PID_FILE: pidFile, EXPECTED_ARGUMENT: arg },
    });

    expect(result).toEqual({ success: true, toolCount: 1 });
    expect(config.getServerToolFilter("local")?.allTools).toEqual(["literal_args"]);
    expect(fs.existsSync(marker)).toBe(false);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("tests a server whose tool has an output schema that cannot be compiled (#79)", async () => {
    const result = await service.testLocalServer({
      id: "schemas",
      name: "schemas",
      command: process.execPath,
      args: [path.resolve("tests/fixtures/output-schema-server.mjs")],
    });

    expect(result).toEqual({ success: true, toolCount: 2 });
    expect(config.getServerToolFilter("schemas")?.allTools).toEqual(["broken", "valid"]);
  });

  it("waits for a child to close after an invalid handshake", async () => {
    const pidFile = path.join(dir, "invalid-pid");
    const script = `
      require("fs").writeFileSync(process.env.PID_FILE, String(process.pid));
      process.stdin.once("data", (data) => {
        const request = JSON.parse(data.toString());
        process.stdout.write(JSON.stringify({jsonrpc:"2.0", id:request.id, result:{}}) + "\\n");
      });
      setInterval(() => {}, 1000);
    `;
    try {
      const result = await service.testLocalServer({
        id: "invalid",
        name: "invalid",
        command: process.execPath,
        args: ["-e", script],
        env: { PID_FILE: pidFile },
      });
      expect(result.success).toBe(false);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      stopFixture(pidFile);
    }
  }, 10000);

  it("performs the HTTP handshake, carries the session and reads SSE tool responses", async () => {
    const requests: Array<{ method: string; headers: http.IncomingHttpHeaders }> = [];
    const url = await listen((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405).end();
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const message = JSON.parse(body);
        requests.push({ method: message.method, headers: req.headers });
        if (message.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: message.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1.0.0" },
              }
            : {
                tools: [
                  {
                    name: "search",
                    description: "Search",
                    inputSchema: { type: "object" },
                    annotations: { readOnlyHint: true },
                  },
                ],
              };
        const response = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        res.setHeader("mcp-session-id", "session-1");
        if (message.method === "tools/list") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${response}\n\n`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(response);
      });
    });
    config.setServerToolFilter("remote:http", {
      allTools: ["search", "removed"],
      disabledTools: ["search", "removed"],
    });

    const result = await service.testRemoteServer({
      id: "http",
      name: "http",
      type: "http",
      url,
      headers: { "X-Custom": "value" },
      bearerToken: "test-token",
    });

    expect(result).toEqual({ success: true, toolCount: 1 });
    expect(requests.map((request) => request.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    for (const request of requests) {
      expect(request.headers.authorization).toBe("Bearer test-token");
      expect(request.headers["x-custom"]).toBe("value");
    }
    expect(requests[2].headers["mcp-session-id"]).toBe("session-1");
    expect(config.getServerToolFilter("remote:http")).toMatchObject({
      allTools: ["search"],
      disabledTools: ["search"],
      toolsData: { search: { annotations: { readOnlyHint: true } } },
    });
  });

  it("reports a real 401 challenge without losing stored tools", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(401, {
        "www-authenticate": 'Bearer resource_metadata="https://auth.test/meta"',
      });
      res.end();
    });
    config.setServerToolFilter("remote:auth", { allTools: ["old"], disabledTools: ["old"] });
    const result = await service.testRemoteServer({ id: "auth", name: "auth", type: "http", url });
    expect(result).toMatchObject({
      success: false,
      error: "Authentication required",
      requiresAuth: true,
    });
    expect(config.getServerToolFilter("remote:auth")).toMatchObject({
      allTools: ["old"],
      disabledTools: ["old"],
      error: "Authentication required",
    });
  });

  it("times out and closes a silent process and a hanging HTTP request", async () => {
    const pidFile = path.join(dir, "silent-pid");
    let closed = false;
    const url = await listen((_req, res) => {
      res.on("close", () => (closed = true));
    });
    try {
      const [local, remote] = await Promise.all([
        service.testLocalServer({
          id: "silent",
          name: "silent",
          command: process.execPath,
          args: [path.resolve("tests/fixtures/silent-server.mjs")],
          env: { PID_FILE: pidFile },
        }),
        service.testRemoteServer({ id: "hanging", name: "hanging", type: "http", url }),
      ]);
      expect(local).toEqual({ success: false, error: "Timeout", toolCount: 0 });
      expect(remote).toEqual({ success: false, error: "Timeout", toolCount: 0 });
      expect(closed).toBe(true);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      stopFixture(pidFile);
    }
  }, 15000);
});
