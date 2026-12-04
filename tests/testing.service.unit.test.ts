/* global Headers, Response */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { mockMcpFetch } from "./fixtures/mock-mcp-fetch.js";
import type { LocalServer, RemoteServer, Server, ToolFilters } from "../src/types/index.js";

const configMocks = vi.hoisted(() => ({
  localServers: [] as any[],
  remoteServers: [] as any[],
  toolFilters: {} as Record<string, any>,
  service: {
    getServerToolFilter: vi.fn(),
    setServerToolFilter: vi.fn(),
    updateRemoteServer: vi.fn(),
    getToolFilters: vi.fn(),
    getLocalServers: vi.fn(),
    getRemoteServers: vi.fn(),
  },
}));

const authMocks = vi.hoisted(() => ({
  service: {
    getValidToken: vi.fn(),
    parseWWWAuthenticate: vi.fn(),
    startOAuthFlow: vi.fn(),
    waitForAuth: vi.fn(),
    stopCallbackServer: vi.fn(),
    hasValidToken: vi.fn(),
    getPendingAuthState: vi.fn(),
  },
}));

const envMocks = vi.hoisted(() => ({
  service: {
    getShellCommand: vi.fn(),
    shouldUseZsh: vi.fn(),
    expandHome: vi.fn((command: string, _home?: string) => command),
  },
}));

const stdioMocks = vi.hoisted(() => ({
  StdioClientTransport: vi.fn(function () {}),
}));

vi.mock("../src/services/config.service.js", () => ({
  getConfigService: (): typeof configMocks.service => configMocks.service,
}));

vi.mock("../src/services/auth.service.js", () => ({
  getAuthService: (): typeof authMocks.service => authMocks.service,
}));

vi.mock("../src/services/environment.service.js", () => ({
  getEnvironmentService: (): typeof envMocks.service => envMocks.service,
}));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: stdioMocks.StdioClientTransport,
}));

import {
  getTestingService,
  resetTestingService,
  TestingService,
} from "../src/services/testing.service.js";

function localServer(overrides: Partial<LocalServer> = {}): LocalServer {
  return {
    id: "local",
    name: "Local",
    command: "node",
    args: ["server.js"],
    ...overrides,
  };
}

function remoteServer(overrides: Partial<RemoteServer> = {}): RemoteServer {
  return {
    id: "remote",
    name: "Remote",
    type: "http",
    url: "https://example.test/mcp",
    ...overrides,
  };
}

function mockLocalTools(tools = [{ name: "search", inputSchema: { type: "object" as const } }]) {
  vi.spyOn(Client.prototype, "connect").mockResolvedValue();
  vi.spyOn(Client.prototype, "listTools").mockResolvedValue({ tools });
}

function resetMocks(): void {
  configMocks.localServers = [];
  configMocks.remoteServers = [];
  configMocks.toolFilters = {};
  configMocks.service.getServerToolFilter.mockImplementation(
    (filterId: string) => configMocks.toolFilters[filterId]
  );
  configMocks.service.setServerToolFilter.mockImplementation((filterId: string, filter: any) => {
    configMocks.toolFilters[filterId] = filter;
  });
  configMocks.service.updateRemoteServer.mockImplementation(
    (serverId: string, patch: Partial<RemoteServer>) => {
      configMocks.remoteServers = configMocks.remoteServers.map((server) =>
        server.id === serverId ? { ...server, ...patch } : server
      );
    }
  );
  configMocks.service.getToolFilters.mockImplementation(() => configMocks.toolFilters);
  configMocks.service.getLocalServers.mockImplementation(() => configMocks.localServers);
  configMocks.service.getRemoteServers.mockImplementation(() => configMocks.remoteServers);

  authMocks.service.getValidToken.mockResolvedValue(undefined);
  authMocks.service.parseWWWAuthenticate.mockReturnValue({
    requiresAuth: true,
    resourceMetadataUrl: "https://auth.test/.well-known/oauth-protected-resource",
  });
  authMocks.service.startOAuthFlow.mockResolvedValue({
    authUrl: "https://auth.test/authorize",
    state: "state",
  });
  authMocks.service.waitForAuth.mockResolvedValue({ success: true });
  authMocks.service.stopCallbackServer.mockImplementation(() => undefined);
  authMocks.service.hasValidToken.mockReturnValue(false);
  authMocks.service.getPendingAuthState.mockReturnValue("state");

  envMocks.service.getShellCommand.mockReturnValue("/bin/zsh");
  envMocks.service.shouldUseZsh.mockReturnValue(false);
  envMocks.service.expandHome.mockImplementation((command: string, _home?: string) => command);

  stdioMocks.StdioClientTransport.mockClear();
}

describe("TestingService unit coverage", () => {
  let service: TestingService;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    resetMocks();
    resetTestingService();
    service = new TestingService();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    resetTestingService();
  });

  it("stores local tools, annotations, and token counts", async () => {
    mockLocalTools([
      { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "plain", inputSchema: { type: "object" } },
    ]);

    await expect(service.testLocalServer(localServer())).resolves.toEqual({
      success: true,
      toolCount: 2,
    });
    expect(stdioMocks.StdioClientTransport).toHaveBeenCalledWith({
      command: "node",
      args: ["server.js"],
      env: expect.any(Object),
      stderr: "ignore",
    });
    expect(configMocks.toolFilters.local.allTools).toEqual(["search", "plain"]);
    expect(configMocks.toolFilters.local.toolsData.search.tokens).toBeGreaterThan(0);
    expect(configMocks.toolFilters.local.toolsData.search.annotations).toEqual({
      readOnlyHint: true,
    });
    expect(configMocks.toolFilters.local.toolsData.plain.annotations).toBeUndefined();
  });

  it("uses zsh with literal arguments and the merged environment", async () => {
    envMocks.service.shouldUseZsh.mockReturnValue(true);
    mockLocalTools();
    const args = ["--dir", "/Users/me/My Projects", "--pattern", "*.ts", "--note", "$(whoami)"];

    await service.testLocalServer(
      localServer({ command: "/usr/local/bin/start-server", args, env: { API_KEY: "secret" } })
    );
    expect(stdioMocks.StdioClientTransport).toHaveBeenCalledWith({
      command: "/bin/zsh",
      args: ["-c", 'exec "$@"', "mcpsm", "/usr/local/bin/start-server", ...args],
      env: expect.objectContaining({ API_KEY: "secret", PATH: process.env.PATH }),
      stderr: "ignore",
    });
  });

  it.each([false, true])("expands commands using the HOME override (zsh: %s)", async (useZsh) => {
    envMocks.service.shouldUseZsh.mockReturnValue(useZsh);
    envMocks.service.expandHome.mockReturnValue("/srv/mcp/bin/server");
    mockLocalTools();

    await service.testLocalServer(
      localServer({ command: "~/bin/server", args: [], env: { HOME: "/srv/mcp" } })
    );
    expect(envMocks.service.expandHome).toHaveBeenCalledWith("~/bin/server", "/srv/mcp");
    expect(stdioMocks.StdioClientTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        command: useZsh ? "/bin/zsh" : "/srv/mcp/bin/server",
        args: useZsh ? ["-c", 'exec "$@"', "mcpsm", "/srv/mcp/bin/server"] : [],
      })
    );
  });

  it("records local transport errors without discarding existing filters", async () => {
    configMocks.toolFilters.local = { allTools: ["previous"], disabledTools: ["previous"] };
    vi.spyOn(Client.prototype, "connect").mockRejectedValue(new Error("spawn failed"));

    await expect(service.testLocalServer(localServer())).resolves.toEqual({
      success: false,
      error: "spawn failed",
      toolCount: 0,
    });
    expect(configMocks.toolFilters.local).toMatchObject({
      allTools: ["previous"],
      disabledTools: ["previous"],
      error: "spawn failed",
    });
  });

  it("tests remote HTTP servers with auth headers and session IDs", async () => {
    const fetchMock = mockMcpFetch([{ name: "fetch", description: "Fetch URL" }]);
    globalThis.fetch = fetchMock;
    authMocks.service.getValidToken.mockResolvedValue("oauth-token");

    const result = await service.testRemoteServer(
      remoteServer({
        oauth: { enabled: true },
        headers: { "X-Custom": "value", Authorization: "Bearer custom-token" },
      })
    );

    expect(result).toEqual({ success: true, toolCount: 1 });
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(3);
    for (const [, init] of posts) {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer oauth-token");
      expect(headers.get("x-custom")).toBe("value");
    }
    expect(new Headers(posts[2][1]?.headers).get("mcp-session-id")).toBe("session-1");
    expect(configMocks.toolFilters["remote:remote"].allTools).toEqual(["fetch"]);
  });

  it("prefers static bearer tokens over OAuth tokens", async () => {
    const fetchMock = mockMcpFetch();
    globalThis.fetch = fetchMock;
    await service.testRemoteServer(
      remoteServer({ bearerToken: "static-token", oauth: { enabled: true } })
    );
    expect(authMocks.service.getValidToken).not.toHaveBeenCalled();
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("authorization")).toBe(
      "Bearer static-token"
    );
  });

  it.each([
    ["initialize", 503],
    ["tools/list", 502],
  ])("reports HTTP errors from %s", async (method, status) => {
    globalThis.fetch = mockMcpFetch([], (message) =>
      message.method === method ? new Response("failure", { status }) : undefined
    );
    await expect(service.testRemoteServer(remoteServer())).resolves.toEqual({
      success: false,
      error: `HTTP ${status}`,
      toolCount: 0,
    });
  });

  it("does not forward credentials to a cross-origin redirect", async () => {
    const fetchMock = mockMcpFetch(
      [],
      () => new Response(null, { status: 307, headers: { location: "https://other.test/mcp" } })
    );
    globalThis.fetch = fetchMock;
    const result = await service.testRemoteServer(remoteServer({ bearerToken: "static-token" }));
    expect(result).toEqual({ success: false, error: "HTTP 307", toolCount: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://example.test/mcp");
  });

  it("handles unauthorized HTTP responses with and without callback-driven OAuth", async () => {
    globalThis.fetch = mockMcpFetch(
      [],
      () =>
        new Response("unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://auth.test/meta"' },
        })
    );

    await expect(service.testRemoteServer(remoteServer(), true)).resolves.toEqual({
      success: false,
      error: "HTTP 401 - Authentication required",
      toolCount: 0,
      requiresAuth: true,
    });
    await expect(service.testRemoteServer(remoteServer())).resolves.toMatchObject({
      success: false,
      error: "Authentication required",
      toolCount: 0,
      requiresAuth: true,
    });
    expect(authMocks.service.parseWWWAuthenticate).toHaveBeenCalledWith(
      'Bearer resource_metadata="https://auth.test/meta"'
    );

    service.setAuthCallback(async (server, authUrl, onComplete) => {
      expect(server.id).toBe("remote-oauth");
      expect(authUrl).toBe("https://auth.test/authorize");
      expect(service.hasAuthInProgress("remote-oauth")).toBe(true);
      await onComplete();
      return true;
    });
    await expect(
      service.testRemoteServer(remoteServer({ id: "remote-oauth", oauth: { enabled: true } }))
    ).resolves.toMatchObject({
      success: false,
      error: "Authentication in progress",
      toolCount: 0,
      requiresAuth: true,
      authInProgress: true,
    });
    expect(service.hasAuthInProgress("remote-oauth")).toBe(false);
  });

  it("uses the POST challenge, not an unrelated GET challenge", async () => {
    const postFetch = mockMcpFetch([], (message) => {
      if (message.method !== "tools/list") return undefined;
      return new Response("unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://auth.test/post"' },
      });
    });
    globalThis.fetch = vi.fn((url, init) => {
      if (init?.method === "GET") {
        return Promise.resolve(
          new Response("unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://auth.test/get"' },
          })
        );
      }
      return postFetch(url, init);
    });

    const result = await service.testRemoteServer(remoteServer());
    expect(result).toMatchObject({ success: false, requiresAuth: true });
    expect(authMocks.service.parseWWWAuthenticate).toHaveBeenCalledWith(
      'Bearer resource_metadata="https://auth.test/post"'
    );
  });

  it("reports errors from the auth callback", async () => {
    globalThis.fetch = mockMcpFetch([], () => new Response("unauthorized", { status: 401 }));
    service.setAuthCallback(async () => {
      throw new Error("callback failed");
    });
    await expect(
      service.testRemoteServer(remoteServer({ oauth: { enabled: true } }))
    ).resolves.toEqual({ success: false, error: "callback failed", toolCount: 0 });
  });

  it("does not start a request or change its result after the deadline", async () => {
    vi.useFakeTimers();
    try {
      let resolveToken: (token: string) => void = () => {};
      authMocks.service.getValidToken.mockReturnValue(
        new Promise<string>((resolve) => (resolveToken = resolve))
      );
      const fetchMock = mockMcpFetch();
      globalThis.fetch = fetchMock;
      const result = service.testRemoteServer(remoteServer({ oauth: { enabled: true } }));
      await vi.advanceTimersByTimeAsync(8000);
      await expect(result).resolves.toEqual({ success: false, error: "Timeout", toolCount: 0 });
      resolveToken("late-token");
      await vi.runAllTicks();
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(configMocks.service.setServerToolFilter).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends existing credentials even when interactive auth is skipped", async () => {
    const fetchMock = mockMcpFetch([], () => new Response("unauthorized", { status: 401 }));
    globalThis.fetch = fetchMock;
    const callback = vi.fn();
    service.setAuthCallback(callback);
    const result = await service.testRemoteServer(
      remoteServer({ bearerToken: "static-token" }),
      true
    );
    expect(result).toMatchObject({ success: false, requiresAuth: true });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("authorization")).toBe(
      "Bearer static-token"
    );
    expect(callback).not.toHaveBeenCalled();
  });

  it("rejects tools that do not meet the MCP schema", async () => {
    globalThis.fetch = mockMcpFetch([], (message) => {
      if (message.method !== "tools/list") return undefined;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { tools: [{ name: "invalid" }] },
        }),
        { headers: { "content-type": "application/json" } }
      );
    });
    const result = await service.testRemoteServer(remoteServer());
    expect(result.success).toBe(false);
    expect(configMocks.toolFilters["remote:remote"].allTools).toEqual([]);
  });

  it("uses one deadline for initialization and tool discovery", async () => {
    vi.useFakeTimers();
    try {
      const responses = mockMcpFetch([{ name: "late" }]);
      globalThis.fetch = vi.fn(async (url, init) => {
        if (init?.method === "POST") {
          const message = JSON.parse(String(init.body));
          if (message.method === "initialize" || message.method === "tools/list") {
            await new Promise((resolve) => setTimeout(resolve, 6000));
          }
        }
        return responses(url, init);
      });
      const result = service.testRemoteServer(remoteServer());
      await vi.advanceTimersByTimeAsync(8000);
      await expect(result).resolves.toEqual({ success: false, error: "Timeout", toolCount: 0 });
      await vi.advanceTimersByTimeAsync(6000);
      expect(configMocks.service.setServerToolFilter).toHaveBeenCalledTimes(1);
      expect(configMocks.toolFilters["remote:remote"].error).toBe("Timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("parses streamable HTTP SSE responses", async () => {
    globalThis.fetch = mockMcpFetch([], (message) => {
      if (message.method !== "tools/list") return undefined;
      const data = JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: [{ name: "stream", inputSchema: { type: "object" } }] },
      });
      return new Response(`data: not-json\n\nevent: message\ndata: ${data}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    await expect(service.testRemoteServer(remoteServer())).resolves.toEqual({
      success: true,
      toolCount: 1,
    });
    expect(configMocks.toolFilters["remote:remote"].allTools).toEqual(["stream"]);
  });

  it.each([null, "data: [DONE]\n\n"])(
    "times out when an SSE response has no result",
    async (body) => {
      vi.useFakeTimers();
      try {
        globalThis.fetch = mockMcpFetch([], (message) => {
          if (message.method !== "tools/list") return undefined;
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        });
        const result = service.testRemoteServer(remoteServer());
        await vi.advanceTimersByTimeAsync(8000);
        await expect(result).resolves.toEqual({ success: false, error: "Timeout", toolCount: 0 });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("normalizes fetch aborts into timeout errors", async () => {
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    globalThis.fetch = vi.fn().mockRejectedValue(abortError);
    await expect(service.testRemoteServer(remoteServer())).resolves.toEqual({
      success: false,
      error: "Timeout",
      toolCount: 0,
    });
  });

  it("tests SSE servers through the MCP SDK transport", async () => {
    vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    vi.spyOn(Client.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "events", inputSchema: { type: "object" } }],
    });
    await expect(service.testRemoteServer(remoteServer({ type: "sse" }))).resolves.toEqual({
      success: true,
      toolCount: 1,
    });
    expect(configMocks.toolFilters["remote:remote"].allTools).toEqual(["events"]);
  });

  it.each([
    ["401 Unauthorized", "HTTP 401 - Authentication required", true],
    ["Timeout", "Timeout", false],
  ])("handles SSE SDK error %s", async (message, error, requiresAuth) => {
    vi.spyOn(Client.prototype, "connect").mockRejectedValue(new Error(message));
    await expect(service.testRemoteServer(remoteServer({ type: "sse" }), true)).resolves.toEqual({
      success: false,
      error,
      toolCount: 0,
      ...(requiresAuth && { requiresAuth: true }),
    });
  });

  it("auto-enables OAuth, completes auth, and retests in testAndAuthenticate", async () => {
    let unauthorized = true;
    globalThis.fetch = mockMcpFetch([{ name: "after-auth" }], () => {
      if (!unauthorized) return undefined;
      unauthorized = false;
      return new Response("unauthorized", { status: 401 });
    });
    const onAuthUrl = vi.fn();
    const server = remoteServer({ oauth: undefined });

    await expect(service.testAndAuthenticate(server, onAuthUrl)).resolves.toEqual({
      success: true,
      toolCount: 1,
    });
    expect(configMocks.service.updateRemoteServer).toHaveBeenCalledWith("remote", {
      oauth: { enabled: true },
    });
    expect(onAuthUrl).toHaveBeenCalledWith("https://auth.test/authorize");
    expect(authMocks.service.waitForAuth).toHaveBeenCalledWith("state");
    expect(authMocks.service.stopCallbackServer).toHaveBeenCalled();
  });

  it("reports failed and unsupported OAuth flows in testAndAuthenticate", async () => {
    globalThis.fetch = mockMcpFetch([], () => new Response("unauthorized", { status: 401 }));
    authMocks.service.startOAuthFlow.mockResolvedValueOnce(null);

    await expect(service.testAndAuthenticate(remoteServer(), vi.fn())).resolves.toEqual({
      success: false,
      error: "Failed to start OAuth flow - server may not support OAuth discovery",
      toolCount: 0,
      requiresAuth: true,
    });

    authMocks.service.startOAuthFlow.mockResolvedValueOnce({
      authUrl: "https://auth.test/authorize",
      state: "failed-state",
    });
    authMocks.service.waitForAuth.mockResolvedValueOnce({ success: false, error: "denied" });

    await expect(service.testAndAuthenticate(remoteServer(), vi.fn())).resolves.toEqual({
      success: false,
      error: "Authentication failed: denied",
      toolCount: 0,
      requiresAuth: true,
    });
  });

  it("retries testRemoteServerWithAuth when auth is in progress", async () => {
    const testRemoteServer = vi
      .spyOn(service, "testRemoteServer")
      .mockResolvedValueOnce({
        success: false,
        error: "Authentication in progress",
        toolCount: 0,
        requiresAuth: true,
        authInProgress: true,
      })
      .mockResolvedValueOnce({ success: true, toolCount: 2 });

    await expect(service.testRemoteServerWithAuth(remoteServer())).resolves.toEqual({
      success: true,
      toolCount: 2,
    });
    expect(authMocks.service.getPendingAuthState).toHaveBeenCalledWith("remote");
    expect(authMocks.service.waitForAuth).toHaveBeenCalledWith("state");
    expect(testRemoteServer).toHaveBeenCalledTimes(2);
  });

  it("selects servers by tool discovery and OAuth requirements", () => {
    configMocks.localServers = [localServer({ id: "known" }), localServer({ id: "unknown" })];
    configMocks.remoteServers = [
      remoteServer({ id: "remote-known" }),
      remoteServer({ id: "remote-unknown", oauth: { enabled: true } }),
    ];
    configMocks.toolFilters = {
      known: { allTools: ["tool"] },
      "remote:remote-known": { allTools: ["tool"] },
    } satisfies ToolFilters;

    expect(service.getServersWithoutTools()).toEqual({
      local: [expect.objectContaining({ id: "unknown" })],
      remote: [expect.objectContaining({ id: "remote-unknown" })],
    });
    expect(service.getServersRequiringAuth()).toEqual([
      expect.objectContaining({ id: "remote-unknown" }),
    ]);
  });

  it("dispatches local and remote testing helpers", async () => {
    const local = localServer();
    const remote = remoteServer();
    vi.spyOn(service, "testLocalServer").mockResolvedValue({ success: true, toolCount: 1 });
    vi.spyOn(service, "testRemoteServer").mockResolvedValue({ success: true, toolCount: 2 });

    await expect(service.testServer(local, "local")).resolves.toEqual({
      success: true,
      toolCount: 1,
    });
    await expect(service.testServer(remote, "remote")).resolves.toEqual({
      success: true,
      toolCount: 2,
    });
  });

  it("tests all servers and streams results with stable indexes", async () => {
    const local = localServer();
    const remote = remoteServer();
    configMocks.localServers = [local];
    configMocks.remoteServers = [remote];
    vi.spyOn(service, "testLocalServer").mockResolvedValue({ success: true, toolCount: 1 });
    vi.spyOn(service, "testRemoteServer").mockResolvedValue({ success: true, toolCount: 2 });

    await expect(service.testAllServers()).resolves.toEqual([
      { server: local as Server, type: "local", result: { success: true, toolCount: 1 } },
      { server: remote as Server, type: "remote", result: { success: true, toolCount: 2 } },
    ]);

    const onResult = vi.fn();
    const streamed = await service.testAllServersStreaming(onResult);
    expect(streamed).toHaveLength(2);
    expect(onResult).toHaveBeenCalledWith({
      server: local,
      type: "local",
      result: { success: true, toolCount: 1 },
      index: 0,
      total: 2,
    });
    expect(onResult).toHaveBeenCalledWith({
      server: remote,
      type: "remote",
      result: { success: true, toolCount: 2 },
      index: 1,
      total: 2,
    });
  });

  it("auto-tests unknown servers only and resets the singleton instance", async () => {
    configMocks.localServers = [localServer({ id: "unknown-local" })];
    configMocks.remoteServers = [remoteServer({ id: "unknown-remote" })];
    const testLocal = vi.spyOn(service, "testLocalServer").mockResolvedValue({
      success: true,
      toolCount: 1,
    });
    const testRemote = vi.spyOn(service, "testRemoteServer").mockResolvedValue({
      success: true,
      toolCount: 1,
    });

    await service.autoTestUnknownServers();
    expect(testLocal).toHaveBeenCalledWith(expect.objectContaining({ id: "unknown-local" }));
    expect(testRemote).toHaveBeenCalledWith(expect.objectContaining({ id: "unknown-remote" }));

    const first = getTestingService();
    expect(getTestingService()).toBe(first);
    resetTestingService();
    expect(getTestingService()).not.toBe(first);
  });

  it("authenticates OAuth servers and reports skipped or failed cases", async () => {
    const servers = [
      remoteServer({ id: "valid", oauth: { enabled: true } }),
      remoteServer({ id: "no-auth-needed", oauth: { enabled: true } }),
      remoteServer({ id: "not-auth-error", oauth: { enabled: true } }),
      remoteServer({ id: "no-flow", oauth: { enabled: true } }),
      remoteServer({ id: "auth-ok", oauth: { enabled: true } }),
      remoteServer({ id: "auth-failed", oauth: { enabled: true } }),
    ];
    configMocks.remoteServers = servers;
    authMocks.service.hasValidToken.mockImplementation(
      (server: { id: string }) => server.id === "valid"
    );
    authMocks.service.startOAuthFlow.mockImplementation((server: RemoteServer) =>
      server.id === "no-flow"
        ? null
        : { authUrl: `https://auth.test/${server.id}`, state: server.id }
    );
    authMocks.service.waitForAuth.mockImplementation((state: string) =>
      state === "auth-failed" ? { success: false, error: "denied" } : { success: true }
    );
    vi.spyOn(service, "testRemoteServer").mockImplementation((server: RemoteServer) => {
      if (server.id === "no-auth-needed") {
        return Promise.resolve({ success: true, toolCount: 0 });
      }
      if (server.id === "not-auth-error") {
        return Promise.resolve({ success: false, error: "HTTP 500", toolCount: 0 });
      }
      return Promise.resolve({
        success: false,
        error: "HTTP 401 - Authentication required",
        toolCount: 0,
        requiresAuth: true,
      });
    });
    const onAuthRequired = vi.fn();
    const onProgress = vi.fn();

    await expect(service.checkAndAuthenticateServers(onAuthRequired, onProgress)).resolves.toEqual({
      authenticated: ["auth-ok"],
      failed: ["not-auth-error", "no-flow", "auth-failed"],
      skipped: ["valid", "no-auth-needed"],
    });
    expect(onAuthRequired).toHaveBeenCalledWith(
      expect.objectContaining({ id: "auth-ok" }),
      "https://auth.test/auth-ok"
    );
    expect(onProgress).toHaveBeenCalledWith("Checking Remote...");
    expect(onProgress).toHaveBeenCalledWith("Remote authenticated successfully");
  });

  it("retests remote servers after interactive auth in testAllServersWithAuth", async () => {
    const remote = remoteServer({ id: "needs-auth", oauth: { enabled: true } });
    configMocks.localServers = [localServer()];
    configMocks.remoteServers = [remote];
    vi.spyOn(service, "testLocalServer").mockResolvedValue({ success: true, toolCount: 1 });
    vi.spyOn(service, "testRemoteServer")
      .mockResolvedValueOnce({
        success: false,
        error: "Authentication in progress",
        toolCount: 0,
        requiresAuth: true,
        authInProgress: true,
      })
      .mockResolvedValueOnce({ success: true, toolCount: 3 });

    const onAuthRequired = vi.fn();

    await expect(service.testAllServersWithAuth(onAuthRequired)).resolves.toEqual([
      {
        server: expect.objectContaining({ id: "local" }),
        type: "local",
        result: { success: true, toolCount: 1 },
      },
      {
        server: remote,
        type: "remote",
        result: { success: true, toolCount: 3 },
      },
    ]);
    expect(onAuthRequired).toHaveBeenCalledWith(remote, "https://auth.test/authorize");
  });
});
