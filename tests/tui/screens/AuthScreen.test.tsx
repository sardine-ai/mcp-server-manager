import React from "react";
import { QueryClient } from "@tanstack/react-query";
import { describe, it, beforeEach, expect, vi } from "vitest";
import { render } from "../setup.js";
import {
  mockConfigService,
  mockAuthService,
  mockTestingService,
  waitForStateUpdate,
  sampleRemoteServers,
  KEYS,
} from "../../tui/setup.js";

import { AuthScreen } from "../../../src/tui/screens/AuthScreen.js";

describe("AuthScreen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfigService.getRemoteServers.mockReturnValue(
      sampleRemoteServers.map((s) => ({ ...s, oauth: { enabled: true } }))
    );
    mockAuthService.isRefreshable.mockReturnValue(false);
  });

  it("keeps credentials and the authorization URL out of the query cache", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockConfigService.getRemoteServers.mockReturnValue([
      {
        ...sampleRemoteServers[0],
        bearerToken: "private-bearer",
        oauth: { enabled: true, clientSecret: "private-client-secret" },
      },
    ]);
    mockAuthService.getTokenForServer.mockReturnValue(null);
    mockAuthService.getStoredToken.mockReturnValue({
      accessToken: "private-access-token",
      refreshToken: "private-refresh-token",
      tokenType: "Bearer",
    });
    mockTestingService.testRemoteServer.mockResolvedValue({ success: false, requiresAuth: true });
    mockAuthService.startOAuthFlow.mockResolvedValue({
      authUrl: "https://auth.test/private-auth-url",
      state: "state",
    });
    mockAuthService.waitForAuth.mockReturnValue(new Promise(() => {}));
    const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />, queryClient);
    await waitForStateUpdate();
    stdin.write("a");
    await waitForStateUpdate();
    expect(lastFrame()).toContain("waiting for browser");
    const cached = JSON.stringify({
      queries: queryClient
        .getQueryCache()
        .getAll()
        .map((query) => ({
          key: query.queryKey,
          data: query.state.data,
        })),
      mutations: queryClient
        .getMutationCache()
        .getAll()
        .map((mutation) => ({
          variables: mutation.state.variables,
          data: mutation.state.data,
        })),
    });
    for (const secret of [
      "private-bearer",
      "private-client-secret",
      "private-access-token",
      "private-refresh-token",
      "private-auth-url",
    ])
      expect(cached).not.toContain(secret);
  });

  it("shows an error when authentication status cannot load", async () => {
    mockConfigService.getRemoteServers.mockImplementationOnce(() => {
      throw new Error("read failed");
    });
    const onBack = vi.fn();
    const { stdin, lastFrame } = render(<AuthScreen onBack={onBack} />);
    await vi.waitFor(() => expect(lastFrame()).toContain("Could not load authentication status"));
    stdin.write("q");
    await vi.waitFor(() => expect(onBack).toHaveBeenCalled());
  });

  it("runs login-all when A is pressed", async () => {
    mockAuthService.startOAuthFlow.mockResolvedValue({ authUrl: "https://auth", state: "state" });
    mockAuthService.waitForAuth.mockResolvedValue({ success: true });
    mockAuthService.hasValidToken.mockReturnValue(false);
    mockAuthService.getTokenForServer.mockReturnValue(null);
    mockTestingService.testRemoteServer?.mockReturnValue(
      Promise.resolve({ success: false, requiresAuth: true })
    );

    const { stdin } = render(<AuthScreen onBack={() => {}} />);
    await waitForStateUpdate();
    stdin.write("a");
    await waitForStateUpdate(300);

    expect(mockAuthService.startOAuthFlow).toHaveBeenCalled();
  });

  it("refreshes the server status immediately after a successful login", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const server = { ...sampleRemoteServers[0], oauth: { enabled: true } };
    let finishAuth!: (result: { success: boolean }) => void;
    mockConfigService.getRemoteServers.mockReturnValue([server]);
    mockAuthService.getTokenForServer.mockReturnValue(null);
    mockAuthService.isTokenExpired.mockReturnValue(false);
    mockAuthService.startOAuthFlow.mockResolvedValue({ authUrl: "https://auth", state: "state" });
    mockAuthService.waitForAuth.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishAuth = resolve;
        })
    );
    mockTestingService.testRemoteServer
      .mockResolvedValueOnce({ success: false, requiresAuth: true })
      .mockResolvedValueOnce({ success: false, requiresAuth: true })
      .mockResolvedValueOnce({ success: true, toolCount: 1 });

    const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />, queryClient);
    await vi.waitFor(() => expect(lastFrame()).toContain("requires authentication"));
    stdin.write(KEYS.ENTER);
    await vi.waitFor(() => expect(mockAuthService.waitForAuth).toHaveBeenCalled());

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      mockAuthService.getTokenForServer.mockReturnValue({
        accessToken: "token",
        refreshToken: "refresh",
        tokenType: "Bearer",
      });
      finishAuth({ success: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(queryClient.getQueryData(["auth-screen-status"])).toMatchObject([
        { serverId: server.id, status: { hasToken: true }, hasRefresh: true },
      ]);
      expect(lastFrame()).toContain("Has refresh");
      expect(lastFrame()).toContain("authenticated successfully");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["flow", "verification"])(
    "keeps a successful login refreshed when the next login fails at %s",
    async (failure) => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const servers = sampleRemoteServers.map((server) => ({
        ...server,
        oauth: { enabled: true },
      }));
      const token = { accessToken: "token", refreshToken: "refresh", tokenType: "Bearer" };
      let loggedIn = false;
      let statusCheckStarted = false;
      let finishAuth!: (result: { success: boolean }) => void;
      let finishStatusCheck!: (result: { success: boolean; requiresAuth: boolean }) => void;
      mockConfigService.getRemoteServers.mockReturnValue(servers);
      mockAuthService.waitForAuth.mockReset();
      mockAuthService.getTokenForServer.mockImplementation((...args: unknown[]) =>
        args[0] === servers[0] && loggedIn ? token : null
      );
      mockAuthService.isTokenExpired.mockReturnValue(false);
      mockAuthService.startOAuthFlow
        .mockResolvedValueOnce({ authUrl: "https://auth", state: "state" })
        .mockResolvedValueOnce(
          failure === "flow" ? null : { authUrl: "https://auth", state: "state" }
        );
      mockAuthService.waitForAuth
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishAuth = resolve;
            })
        )
        .mockResolvedValueOnce({ success: true });
      mockTestingService.testRemoteServer.mockImplementation((...args: unknown[]) => {
        if (!args[1]) {
          return Promise.resolve(
            args[0] === servers[1]
              ? { success: false, error: "HTTP 401", requiresAuth: true }
              : { success: true, toolCount: 1 }
          );
        }
        if (args[0] === servers[1] && loggedIn && !statusCheckStarted) {
          statusCheckStarted = true;
          return new Promise((resolve) => {
            finishStatusCheck = resolve;
          });
        }
        return Promise.resolve({ success: false, requiresAuth: true });
      });

      const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />, queryClient);
      await vi.waitFor(() => expect(lastFrame()).toContain("requires authentication"));
      stdin.write("a");
      await vi.waitFor(() => expect(mockAuthService.waitForAuth).toHaveBeenCalled());

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        loggedIn = true;
        finishAuth({ success: true });
        await vi.advanceTimersByTimeAsync(100);
        expect(lastFrame()).toContain(
          failure === "flow" ? "Could not start OAuth flow" : "connection test failed: HTTP 401"
        );
        finishStatusCheck({ success: false, requiresAuth: true });
        await vi.advanceTimersByTimeAsync(100);
        expect(queryClient.getQueryData(["auth-screen-status"])).toMatchObject([
          { serverId: servers[0].id, status: { hasToken: true }, hasRefresh: true },
          { serverId: servers[1].id, status: { requiresAuth: true } },
        ]);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("keeps OAuth cancellation available while waiting for the browser", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([
      { ...sampleRemoteServers[0], oauth: { enabled: true } },
    ]);
    mockAuthService.getTokenForServer.mockReturnValue(null);
    mockAuthService.startOAuthFlow.mockResolvedValue({ authUrl: "https://auth", state: "state" });
    mockAuthService.waitForAuth.mockReturnValue(new Promise(() => {}));
    mockTestingService.testRemoteServer.mockResolvedValue({ success: false, requiresAuth: true });
    const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />);
    await waitForStateUpdate();
    stdin.write("a");
    await vi.waitFor(() => expect(lastFrame()).toContain("waiting for browser"));
    stdin.write(KEYS.ESCAPE);
    await vi.waitFor(() => expect(lastFrame()).toContain("Authentication cancelled"));
    expect(mockAuthService.cancelPendingAuth).toHaveBeenCalledWith(sampleRemoteServers[0].id);
  });

  it("revokes a token when confirmed after pressing R", async () => {
    mockAuthService.hasValidToken.mockReturnValue(true);
    mockAuthService.getTokenForServer.mockReturnValue({
      accessToken: "token",
      refreshToken: "refresh",
      tokenType: "Bearer",
    });

    const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />);
    await waitForStateUpdate();

    await waitForStateUpdate(200);
    stdin.write("r");
    await waitForStateUpdate(200);
    expect(lastFrame()).toContain("Revoke Token");

    stdin.write("Y");
    await waitForStateUpdate(500);

    expect(mockAuthService.removeToken).toHaveBeenCalledWith(sampleRemoteServers[0].id);
  });

  it("reports connection failure after OAuth completes instead of login success", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([
      { ...sampleRemoteServers[0], oauth: { enabled: true } },
    ]);
    mockAuthService.getTokenForServer.mockReturnValue(null);
    mockAuthService.startOAuthFlow.mockResolvedValue({ authUrl: "https://auth", state: "state" });
    mockAuthService.waitForAuth.mockResolvedValue({ success: true });
    mockTestingService.testRemoteServer.mockResolvedValue({
      success: false,
      toolCount: 0,
      error: "HTTP 401",
    });
    const onAuthComplete = vi.fn();
    const { stdin, lastFrame } = render(
      <AuthScreen onBack={() => {}} onAuthComplete={onAuthComplete} />
    );
    await waitForStateUpdate();
    stdin.write("a");
    await waitForStateUpdate(300);

    expect(lastFrame()).toContain("connection test failed: HTTP 401");
    expect(lastFrame()).not.toContain("authenticated successfully");
    expect(onAuthComplete).toHaveBeenCalledWith(sampleRemoteServers[0].id, false);
  });

  it("allows revoking a credential stored for another URL, which no longer authenticates", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([sampleRemoteServers[0]]);
    mockAuthService.getTokenForServer.mockReturnValue(null);
    mockAuthService.getStoredToken.mockReturnValue({
      accessToken: "old",
      refreshToken: "old-refresh",
      tokenType: "Bearer",
      resourceUrl: "https://previous.test/mcp",
    });
    const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />);
    await waitForStateUpdate();

    stdin.write("r");
    await waitForStateUpdate(200);
    expect(lastFrame()).toContain("Revoke Token");

    stdin.write("Y");
    await waitForStateUpdate(300);
    expect(mockAuthService.removeToken).toHaveBeenCalledWith(sampleRemoteServers[0].id);
  });

  it("keeps a new login when a previous status check finishes late", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const server = { ...sampleRemoteServers[0], oauth: { enabled: true } };
    const token = { accessToken: "token", refreshToken: "refresh", tokenType: "Bearer" };
    let hasToken = true;
    let finishCheck!: (result: { success: boolean; requiresAuth: boolean }) => void;
    mockConfigService.getRemoteServers.mockReturnValue([server]);
    mockAuthService.getTokenForServer.mockImplementation(() => (hasToken ? token : null));
    mockAuthService.getStoredToken.mockImplementation(() => (hasToken ? token : null));
    mockAuthService.removeToken.mockImplementationOnce(() => {
      hasToken = false;
    });
    mockAuthService.startOAuthFlow.mockResolvedValue({ authUrl: "https://auth", state: "state" });
    mockAuthService.waitForAuth.mockImplementationOnce(async () => {
      hasToken = true;
      return { success: true };
    });
    mockTestingService.testRemoteServer
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCheck = resolve;
          })
      )
      .mockResolvedValueOnce({ success: false, requiresAuth: true })
      .mockResolvedValueOnce({ success: true, toolCount: 1 });

    const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />, queryClient);
    await waitForStateUpdate();
    stdin.write("r");
    await waitForStateUpdate();
    stdin.write("y");
    await waitForStateUpdate();
    stdin.write("a");
    await waitForStateUpdate(300);
    expect(lastFrame()).toContain("authenticated successfully");

    finishCheck({ success: false, requiresAuth: true });
    await waitForStateUpdate();
    expect(lastFrame()).toContain("authenticated successfully");
    expect(queryClient.getQueryData(["auth-screen-status"])).toMatchObject([
      { serverId: server.id, status: { hasToken: true, requiresAuth: false } },
    ]);
  });

  it("goes back on ESC", async () => {
    const onBack = vi.fn();
    const { stdin } = render(<AuthScreen onBack={onBack} />);
    await vi.waitFor(() => expect(stdin.listenerCount("readable")).toBeGreaterThan(0));
    stdin.write(KEYS.ESCAPE);
    await vi.waitFor(() => expect(onBack).toHaveBeenCalled());
  });

  it("allows login when an expired token has a refresh token but refresh fails", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([
      { ...sampleRemoteServers[0], oauth: { enabled: true } },
    ]);
    mockAuthService.getTokenForServer.mockReturnValue({
      accessToken: "expired",
      refreshToken: "expired-refresh",
      tokenType: "Bearer",
    });
    mockAuthService.isTokenExpired.mockReturnValue(true);
    mockAuthService.isRefreshable.mockReturnValue(true);
    mockAuthService.ensureValidToken.mockResolvedValue(false);
    mockAuthService.startOAuthFlow.mockResolvedValue(null);
    const { stdin, lastFrame } = render(<AuthScreen onBack={() => {}} />);
    await waitForStateUpdate();

    expect(lastFrame()).toContain("requires authentication");
    stdin.write(KEYS.ENTER);
    await waitForStateUpdate();
    expect(mockAuthService.startOAuthFlow).toHaveBeenCalled();
  });
});
