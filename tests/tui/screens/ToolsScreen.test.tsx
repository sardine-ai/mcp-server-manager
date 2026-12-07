/**
 * ToolsScreen Tests
 */

import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render } from "../setup.js";
import {
  mockConfigService,
  mockDaemonService,
  mockTestingService,
  sampleLocalServers,
  waitForStateUpdate,
  KEYS,
} from "../setup.js";

// Setup mocks before importing component
vi.mock("../../../src/services/config.service.js", () => ({
  getConfigService: vi.fn(() => mockConfigService),
}));

vi.mock("../../../src/services/testing.service.js", () => ({
  getTestingService: vi.fn(() => mockTestingService),
}));

vi.mock("../../../src/shared/server-events.js", () => ({
  readServerEvents: vi.fn(() => []),
  formatServerEvent: vi.fn(
    (event: { timestamp: string; source: string; message: string }) =>
      `${event.timestamp} [${event.source}] ${event.message}`
  ),
}));

import { readServerEvents } from "../../../src/shared/server-events.js";
import { ToolsScreen } from "../../../src/tui/screens/ToolsScreen.js";

const mockReadServerEvents = vi.mocked(readServerEvents);

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("ToolsScreen", () => {
  const mockOnBack = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfigService.getLocalServers.mockReturnValue([]);
    mockConfigService.getRemoteServers.mockReturnValue([]);
  });

  describe("Rendering - No Server Selected", () => {
    it("should render global token view title", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} />);

      expect(lastFrame()).toContain("Token Usage");
    });

    it("should show empty global state when no servers", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} />);

      expect(lastFrame()).toContain("No servers configured");
    });

    it("counts only enabled tools in the global token total", () => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.getToolFilters.mockReturnValue({
        server1: {
          allTools: ["read", "delete"],
          disabledTools: ["delete"],
          toolsData: { read: { tokens: 10 }, delete: { tokens: 20 } },
          totalTokens: 30,
        },
      });

      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} />);
      expect(lastFrame()).toContain("Total tokens: 10");
    });
  });

  describe("Rendering - With Server Selected", () => {
    beforeEach(() => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.getToolFilters.mockReturnValue({
        server1: {
          allTools: ["tool1", "tool2", "tool3"],
          disabledTools: ["tool3"],
        },
      });
    });

    it("should display server name in title when server is selected", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      expect(lastFrame()).toContain("Server One");
    });

    it("should show tools list when server has tools", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      expect(lastFrame()).toContain("tool1");
      expect(lastFrame()).toContain("tool2");
      expect(lastFrame()).toContain("tool3");
    });

    it("should show server logs when L is pressed", async () => {
      mockReadServerEvents.mockReturnValue([
        {
          timestamp: "2026-12-07T10:00:00.000Z",
          serverId: "server1",
          source: "auth",
          level: "error",
          message: "OAuth refresh failed: invalid_grant (HTTP 400)",
        },
      ]);

      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );

      stdin.write("l");
      await waitForStateUpdate();

      expect(mockReadServerEvents).toHaveBeenCalledWith("/tmp/test", "server1", 30);
      expect(lastFrame()).toContain("Logs: Server One");
      expect(lastFrame()).toContain("OAuth refresh failed: invalid_grant");
    });
  });

  describe("Navigation", () => {
    it("should call onBack when Q is pressed", () => {
      const { stdin } = render(<ToolsScreen onBack={mockOnBack} />);

      stdin.write("q");

      expect(mockOnBack).toHaveBeenCalled();
    });

    it("should call onBack when ESC is pressed", async () => {
      const { stdin } = render(<ToolsScreen onBack={mockOnBack} />);

      stdin.write(KEYS.ESCAPE);

      await vi.waitFor(() => expect(mockOnBack).toHaveBeenCalled());
    });

    it("should navigate between tools with arrow keys", async () => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.getToolFilters.mockReturnValue({
        server1: {
          allTools: ["tool1", "tool2", "tool3"],
          disabledTools: [],
        },
      });

      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );

      const initialFrame = lastFrame();
      expect(initialFrame).toContain("→");

      stdin.write(KEYS.DOWN);
      await waitForStateUpdate();

      expect(lastFrame()).toContain("→");
    });
  });

  describe("Tool Management", () => {
    beforeEach(() => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.getToolFilters.mockReturnValue({
        server1: {
          allTools: ["tool1", "tool2", "tool3"],
          disabledTools: [],
        },
      });
    });

    it.each([true, false])("should toggle a tool with enabled state %s", async (enabled) => {
      mockConfigService.isToolEnabled.mockReturnValueOnce(enabled);
      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      // Toggle first tool
      stdin.write(KEYS.SPACE);
      await waitForStateUpdate();

      expect(mockConfigService.setToolsEnabled).toHaveBeenCalledWith(
        "server1",
        ["tool1"],
        !enabled
      );
      expect(mockDaemonService.refreshTools).toHaveBeenCalledOnce();
    });

    it("should enable all tools with A key", async () => {
      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      // Enable all
      stdin.write("a");
      await waitForStateUpdate();

      expect(mockConfigService.enableAllTools).toHaveBeenCalled();
    });

    it("should disable all tools with N key", async () => {
      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      // Disable all
      stdin.write("n");
      await waitForStateUpdate();

      expect(mockConfigService.disableAllTools).toHaveBeenCalled();
    });
  });

  describe("Tool Annotations", () => {
    beforeEach(() => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.getToolFilters.mockReturnValue({
        server1: {
          allTools: ["read_a", "read_b", "delete_a", "plain"],
          disabledTools: [],
          toolsData: {
            read_a: { tokens: 10, annotations: { readOnlyHint: true, idempotentHint: true } },
            read_b: { tokens: 10, annotations: { readOnlyHint: true } },
            delete_a: { tokens: 10, annotations: { destructiveHint: true } },
            plain: { tokens: 10 },
          },
        },
      });
    });

    it("should show badges next to annotated tools", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      const frame = lastFrame() ?? "";
      expect(frame).toContain("[read-only]");
      expect(frame).toContain("[destructive]");
      expect(frame).toContain("[idempotent]");
    });

    it("should show group rows with counts above the tools", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      const frame = lastFrame() ?? "";
      expect(frame).toContain("All read-only (2)");
      expect(frame).toContain("All destructive (1)");
    });

    it("should not show group rows when no tool has annotations", () => {
      mockConfigService.getToolFilters.mockReturnValue({
        server1: { allTools: ["plain"], disabledTools: [], toolsData: { plain: { tokens: 10 } } },
      });

      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      expect(lastFrame()).not.toContain("All read-only");
      expect(lastFrame()).not.toContain("All destructive");
    });

    it("should disable the whole group with Space when all of it is enabled", async () => {
      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      stdin.write(KEYS.SPACE);
      await waitForStateUpdate();

      expect(mockConfigService.setToolsEnabled).toHaveBeenCalledWith(
        "server1",
        ["read_a", "read_b"],
        false
      );
    });

    it("should enable the whole group with Space when part of it is disabled", async () => {
      mockConfigService.getToolFilters.mockReturnValue({
        server1: {
          allTools: ["read_a", "read_b"],
          disabledTools: ["read_b"],
          toolsData: {
            read_a: { tokens: 10, annotations: { readOnlyHint: true } },
            read_b: { tokens: 10, annotations: { readOnlyHint: true } },
          },
        },
      });

      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      stdin.write(KEYS.SPACE);
      await waitForStateUpdate();

      expect(mockConfigService.setToolsEnabled).toHaveBeenCalledWith(
        "server1",
        ["read_a", "read_b"],
        true
      );
    });

    it("should toggle a single tool when Space is pressed on a tool row", async () => {
      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      stdin.write(KEYS.DOWN);
      await waitForStateUpdate();
      stdin.write(KEYS.DOWN);
      await waitForStateUpdate();
      stdin.write(KEYS.SPACE);
      await waitForStateUpdate();

      expect(mockConfigService.setToolsEnabled).toHaveBeenCalledExactlyOnceWith(
        "server1",
        ["read_a"],
        false
      );
    });
  });

  describe("Rediscovery", () => {
    const unannotated = {
      server1: {
        allTools: ["read", "write"],
        disabledTools: [],
        toolsData: { read: { tokens: 10 }, write: { tokens: 10 } },
      },
    };
    const annotated = {
      server1: {
        allTools: ["read", "write"],
        disabledTools: [],
        toolsData: {
          read: { tokens: 10, annotations: { readOnlyHint: true } },
          write: { tokens: 10 },
        },
      },
    };

    beforeEach(() => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.findServer.mockReturnValue({
        server: sampleLocalServers[0],
        type: "local",
      });
    });

    it("should keep the selected tool when rediscovery adds group rows", async () => {
      mockConfigService.getToolFilters.mockReturnValue(unannotated);
      mockTestingService.testServer.mockImplementationOnce(async () => {
        mockConfigService.getToolFilters.mockReturnValue(annotated);
        return { success: true, toolCount: 2 };
      });

      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      stdin.write(KEYS.DOWN);
      await waitForStateUpdate();
      stdin.write("x");
      await waitForStateUpdate();
      stdin.write(KEYS.SPACE);
      await waitForStateUpdate();

      expect(mockConfigService.setToolsEnabled).toHaveBeenCalledExactlyOnceWith(
        "server1",
        ["write"],
        false
      );
    });

    it("should keep the selected tool when rediscovery removes group rows", async () => {
      mockConfigService.getToolFilters.mockReturnValue(annotated);
      mockTestingService.testServer.mockImplementationOnce(async () => {
        mockConfigService.getToolFilters.mockReturnValue(unannotated);
        return { success: true, toolCount: 2 };
      });

      const { stdin } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      stdin.write(KEYS.UP);
      await waitForStateUpdate();
      stdin.write("x");
      await waitForStateUpdate();
      stdin.write(KEYS.SPACE);
      await waitForStateUpdate();

      expect(mockConfigService.setToolsEnabled).toHaveBeenCalledExactlyOnceWith(
        "server1",
        ["write"],
        false
      );
    });
  });

  describe("Discovery", () => {
    beforeEach(() => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.getToolFilters.mockReturnValue({
        server1: { allTools: ["alpha"], disabledTools: [] },
        server2: { allTools: ["beta"], disabledTools: [] },
      });
      mockConfigService.findServer.mockReturnValue({
        server: sampleLocalServers[0],
        type: "local",
      });
    });

    it("shows progress and ignores repeated X while discovery runs", async () => {
      const discovery = createDeferred<{ success: boolean; toolCount?: number }>();
      mockTestingService.testServer.mockImplementationOnce(() => discovery.promise);
      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );

      stdin.write("x");
      await waitForStateUpdate();
      stdin.write("x");
      await waitForStateUpdate();

      expect(lastFrame()).toContain("Discovering tools...");
      expect(mockTestingService.testServer).toHaveBeenCalledOnce();

      discovery.resolve({ success: true, toolCount: 1 });
      await waitForStateUpdate();
    });

    it("reports discovered tools and refreshes the daemon", async () => {
      mockTestingService.testServer.mockImplementationOnce(async () => ({
        success: true,
        toolCount: 2,
      }));
      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );

      stdin.write("x");
      await waitForStateUpdate();

      expect(mockTestingService.testServer).toHaveBeenCalledWith(sampleLocalServers[0], "local");
      expect(lastFrame()).toContain("Discovered 2 tools");
      expect(mockDaemonService.refreshTools).toHaveBeenCalledOnce();
    });

    it("does not refresh the daemon when the selected server is missing", async () => {
      mockConfigService.findServer.mockReturnValue(undefined);
      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );
      stdin.write("x");
      await waitForStateUpdate();
      expect(lastFrame()).toContain("Server not found");
      expect(mockDaemonService.refreshTools).not.toHaveBeenCalled();
    });

    it("shows the error returned by a failed discovery and refreshes the daemon", async () => {
      mockTestingService.testServer.mockImplementationOnce(async () => ({
        success: false,
        error: "Connection refused",
      }));
      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );

      stdin.write("x");
      await waitForStateUpdate();

      expect(lastFrame()).toContain("Connection refused");
      expect(mockDaemonService.refreshTools).toHaveBeenCalledOnce();
    });

    it("shows the error thrown by discovery and refreshes the daemon", async () => {
      mockTestingService.testServer.mockRejectedValueOnce(new Error("Spawn failed"));
      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );

      stdin.write("x");
      await waitForStateUpdate();

      expect(lastFrame()).toContain("Spawn failed");
      expect(mockDaemonService.refreshTools).toHaveBeenCalledOnce();
    });

    it("does not apply the previous server's tools when another server is opened during discovery", async () => {
      const discovery = createDeferred<{ success: boolean; toolCount?: number }>();
      mockTestingService.testServer.mockImplementationOnce(() => discovery.promise);
      const { stdin, lastFrame } = render(
        <ToolsScreen onBack={mockOnBack} initialServerId="server1" />
      );

      stdin.write("x");
      await waitForStateUpdate();
      stdin.write("g");
      await waitForStateUpdate();
      stdin.write(KEYS.DOWN);
      await waitForStateUpdate();
      stdin.write(KEYS.ENTER);
      await waitForStateUpdate();

      mockConfigService.getToolFilters.mockReturnValue({
        server1: { allTools: ["alpha", "gamma"], disabledTools: [] },
        server2: { allTools: ["beta"], disabledTools: [] },
      });
      discovery.resolve({ success: true, toolCount: 2 });
      await waitForStateUpdate();

      expect(lastFrame()).toContain("beta");
      expect(lastFrame()).not.toContain("gamma");
      expect(lastFrame()).not.toContain("Discovered 2 tools");
    });
  });

  describe("Help Text", () => {
    it("should display keyboard shortcuts", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} />);

      const frame = lastFrame();
      expect(frame).toMatch(/Q|Back/i);
    });
  });

  describe("No Tools Discovered", () => {
    beforeEach(() => {
      mockConfigService.getLocalServers.mockReturnValue(sampleLocalServers);
      mockConfigService.getToolFilters.mockReturnValue({
        server1: {
          allTools: [],
          disabledTools: [],
        },
      });
    });

    it("should show message when no tools discovered", () => {
      const { lastFrame } = render(<ToolsScreen onBack={mockOnBack} initialServerId="server1" />);

      expect(lastFrame()).toContain("No tools discovered");
    });
  });
});
