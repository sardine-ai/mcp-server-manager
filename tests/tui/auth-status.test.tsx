import React from "react";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolFilters } from "../../src/types/index.js";
import {
  mockAuthService,
  mockConfigService,
  mockTestingService,
  render,
  sampleLocalServers,
  sampleRemoteServers,
  waitForStateUpdate,
} from "./setup.js";
import { App } from "../../src/tui/App.js";

describe("main screen authentication status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfigService.getLocalServers.mockReturnValue([]);
    mockConfigService.getRemoteServers.mockReturnValue([]);
    mockConfigService.getToolFilters.mockReturnValue({});
    mockAuthService.hasValidToken.mockReturnValue(false);
    mockAuthService.isRefreshable.mockReturnValue(false);
    mockAuthService.getValidToken.mockResolvedValue("refreshed-token");
    mockTestingService.autoTestUnknownServers.mockResolvedValue(undefined);
  });

  it("keeps the warning when an expired token cannot refresh", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([
      { ...sampleRemoteServers[0], oauth: { enabled: true } },
    ]);
    mockAuthService.isRefreshable.mockReturnValue(true);
    mockAuthService.getValidToken.mockResolvedValue(null);

    const { lastFrame } = render(<App />);
    await waitForStateUpdate();
    expect(lastFrame()).toContain("needs auth");
  });

  it("clears the warning after a successful refresh without an auth error", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([
      { ...sampleRemoteServers[0], oauth: { enabled: true } },
    ]);
    let valid = false;
    mockAuthService.hasValidToken.mockImplementation(() => valid);
    mockAuthService.isRefreshable.mockImplementation(() => !valid);
    mockAuthService.getValidToken.mockImplementation(async () => {
      valid = true;
      return "refreshed-token";
    });

    const { lastFrame } = render(<App />);
    await waitForStateUpdate();
    expect(lastFrame()).not.toContain("needs auth");
  });

  it("keeps a non-OAuth authentication error when returning from another screen", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([sampleRemoteServers[0]]);
    mockConfigService.getToolFilters.mockReturnValue({
      "remote:remote1": { error: "HTTP 401 - Authentication required" },
    });

    const { lastFrame, stdin } = render(<App />);
    await waitForStateUpdate();
    expect(lastFrame()).toContain("needs auth");
    stdin.write("g");
    await waitForStateUpdate();
    stdin.write("q");
    await waitForStateUpdate();
    expect(lastFrame()).toContain("needs auth");
  });

  it("does not let a completed token refresh hide a newer 401", async () => {
    mockConfigService.getRemoteServers.mockReturnValue([
      { ...sampleRemoteServers[0], oauth: { enabled: true } },
    ]);
    let filters: ToolFilters = {};
    let valid = false;
    let finishRefresh!: (token: string | null) => void;
    let finishDiscovery!: () => void;
    const refresh = new Promise<string | null>((resolve) => {
      finishRefresh = resolve;
    });
    const discovery = new Promise<void>((resolve) => {
      finishDiscovery = resolve;
    });
    mockConfigService.getToolFilters.mockImplementation(() => filters);
    mockAuthService.hasValidToken.mockImplementation(() => valid);
    mockAuthService.isRefreshable.mockImplementation(() => !valid);
    mockAuthService.getValidToken.mockReturnValue(refresh);
    mockTestingService.autoTestUnknownServers.mockReturnValue(discovery);

    const { lastFrame } = render(<App />);
    await waitForStateUpdate();
    filters = { "remote:remote1": { error: "HTTP 401 - Authentication required" } };
    finishDiscovery();
    await waitForStateUpdate();
    valid = true;
    finishRefresh("refreshed-token");
    await waitForStateUpdate();
    expect(lastFrame()).toContain("needs auth");
  });

  it("uses the current server URL when an older refresh finishes", async () => {
    let servers = [{ ...sampleRemoteServers[0], oauth: { enabled: true } }];
    let oldTokenValid = false;
    let finishRefresh!: (token: string | null) => void;
    mockConfigService.getRemoteServers.mockImplementation(() => servers);
    mockAuthService.hasValidToken.mockImplementation(
      (server) => server.url === sampleRemoteServers[0].url && oldTokenValid
    );
    mockAuthService.isRefreshable.mockImplementation(
      (server) => server.url === sampleRemoteServers[0].url
    );
    mockAuthService.getValidToken.mockReturnValue(
      new Promise((resolve) => {
        finishRefresh = resolve;
      })
    );

    const { lastFrame, stdin } = render(<App />);
    await waitForStateUpdate();
    stdin.write("g");
    await waitForStateUpdate();
    servers = [{ ...servers[0], url: "https://new.example.test/mcp" }];
    stdin.write("q");
    await waitForStateUpdate();
    oldTokenValid = true;
    finishRefresh("old-token");
    await waitForStateUpdate();
    expect(lastFrame()).toContain("needs auth");
  });

  it("does not restore a removed server after a refresh completes", async () => {
    let servers = [{ ...sampleRemoteServers[0], oauth: { enabled: true } }];
    let finishRefresh!: (token: string | null) => void;
    mockConfigService.getRemoteServers.mockImplementation(() => servers);
    mockAuthService.isRefreshable.mockReturnValue(true);
    mockAuthService.getValidToken.mockReturnValue(
      new Promise((resolve) => {
        finishRefresh = resolve;
      })
    );

    const { lastFrame, stdin } = render(<App />);
    await waitForStateUpdate();
    stdin.write("g");
    await waitForStateUpdate();
    servers = [];
    stdin.write("q");
    await waitForStateUpdate();
    finishRefresh("old-token");
    await waitForStateUpdate();
    expect(lastFrame()).not.toContain("Remote One");
  });

  it("does not cache credentials while refreshing authentication", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockConfigService.getRemoteServers.mockReturnValue([
      {
        ...sampleRemoteServers[0],
        bearerToken: "private-bearer",
        oauth: { enabled: true, clientSecret: "private-client-secret" },
      },
    ]);
    mockAuthService.isRefreshable.mockReturnValue(true);
    mockAuthService.getValidToken.mockResolvedValue("private-access-token");

    const { lastFrame } = render(<App />, queryClient);
    await waitForStateUpdate();
    expect(lastFrame()).toContain("needs auth");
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
    expect(cached).not.toContain("private-bearer");
    expect(cached).not.toContain("private-client-secret");
    expect(cached).not.toContain("private-access-token");
  });

  it("updates displayed tool counts after discovery", async () => {
    mockConfigService.getLocalServers.mockReturnValue([sampleLocalServers[0]]);
    let filters: ToolFilters = {};
    let finishDiscovery!: () => void;
    mockConfigService.getToolFilters.mockImplementation(() => filters);
    mockTestingService.autoTestUnknownServers.mockReturnValue(
      new Promise<void>((resolve) => {
        finishDiscovery = resolve;
      })
    );

    const { lastFrame } = render(<App />);
    filters = { server1: { allTools: ["one", "two"], disabledTools: [] } };
    finishDiscovery();
    await waitForStateUpdate();
    expect(lastFrame()).toContain("2/2 tools");
  });
});
