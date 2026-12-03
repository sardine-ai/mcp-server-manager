/* global ReadableStream, ReadableStreamDefaultController, Response, Headers, TextEncoder */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCredentialCommand } from "../src/services/credential-command.service.js";
import { getConfigService, resetConfigService } from "../src/services/config.service.js";
import { resetAuthService } from "../src/services/auth.service.js";
import { TestingService } from "../src/services/testing.service.js";
import type { RemoteServer } from "../src/types/index.js";

describe("remote credential commands", () => {
  let dir: string;
  let secretFile: string;
  let server: RemoteServer;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-helper-"));
    secretFile = path.join(dir, "secret");
    vi.stubEnv("MCP_MANAGER_CONFIG_DIR", path.join(dir, "config"));
    getConfigService(path.join(dir, "config"));
    server = {
      id: "remote",
      name: "Remote",
      type: "http",
      url: "https://remote.test/mcp",
      bearerTokenCommand: [
        process.execPath,
        "-e",
        'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))',
        "--",
        secretFile,
      ],
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetConfigService();
    resetAuthService();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("passes arguments literally and uses a private working directory with closed stdin", async () => {
    vi.stubEnv("MCPSM_TEST_PRIVATE_VALUE", "should-not-inherit");
    const arg = 'literal argument with spaces, "$VALUE" and ;';
    const cwd = getConfigService().getPaths().configDir;
    const command = [
      process.execPath,
      "-e",
      'process.stdin.on("end", () => process.stdout.write(JSON.stringify([process.argv[1], process.cwd(), process.env.MCPSM_TEST_PRIVATE_VALUE]))); process.stdin.resume()',
      "--",
      arg,
    ];
    const output = await runCredentialCommand(command, cwd);
    expect(JSON.parse(output)).toEqual([arg, fs.realpathSync(cwd), null]);
  });

  it.each([
    ["missing executable", ["-i"]],
    ["empty output", ["-e", "process.exit(0)"]],
    ["multiline output", ["-e", 'console.log("first"); console.log("second")']],
    ["oversized output", ["-e", 'console.log("a".repeat(17000))']],
    ["failed exit", ["-e", 'console.error("private-output"); process.exit(1)']],
  ])("rejects %s with a safe error", async (kind, args) => {
    const executable = kind === "missing executable" ? path.join(dir, "missing") : process.execPath;
    const run = runCredentialCommand([executable, ...args], dir);
    await expect(run).rejects.toThrow("Credential command");
    await expect(run).rejects.not.toThrow("private-output");
  });

  it("bounds how long it waits for a helper", { timeout: 9000 }, async () => {
    await expect(
      runCredentialCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], dir)
    ).rejects.toThrow("timed out");
  });

  it("uses the latest token for each HTTP test and reports a 401 without triggering OAuth", async () => {
    fs.writeFileSync(secretFile, "first-token\n");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { tools: [] } })))
      .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new TestingService();

    await expect(service.testRemoteServer(server)).resolves.toMatchObject({ success: true });
    fs.writeFileSync(secretFile, "rotated-token\n");
    await expect(service.testAndAuthenticate(server, vi.fn())).resolves.toEqual({
      success: false,
      error: "HTTP 401 - Bearer token rejected",
      toolCount: 0,
    });
    expect(
      fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("Authorization"))
    ).toEqual(["Bearer first-token", "Bearer first-token", "Bearer rotated-token"]);
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    const filter = fs.readFileSync(getConfigService().getPaths().toolFiltersPath, "utf8");
    expect(filter).not.toContain("rotated-token");
  });

  it("uses the helper for the SSE stream and message requests", async () => {
    fs.writeFileSync(secretFile, "stream-token\n");
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const sse = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        controller.enqueue(encoder.encode("event: endpoint\ndata: /messages\n\n"));
      },
    });
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === "POST") {
        const message = JSON.parse(String(init.body)) as { id?: number; method: string };
        if (message.id !== undefined) {
          const result =
            message.method === "initialize"
              ? {
                  protocolVersion: "2024-11-05",
                  capabilities: {},
                  serverInfo: { name: "remote", version: "1" },
                }
              : { tools: [] };
          stream?.enqueue(
            encoder.encode(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result,
              })}\n\n`
            )
          );
        }
        return new Response(null, { status: 202 });
      }
      return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new TestingService().testRemoteServer({ ...server, type: "sse" })
    ).resolves.toMatchObject({ success: true });
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer stream-token");
      expect(init?.redirect).toBe("error");
    }
  });
});
