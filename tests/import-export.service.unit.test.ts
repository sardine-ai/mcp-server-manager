import { describe, it, expect, vi, beforeEach } from "vitest";
import { ImportExportService } from "../src/services/import-export.service.js";

const mockConfigService = {
  findLocalServer: vi.fn(),
  findRemoteServer: vi.fn(),
  addLocalServer: vi.fn(() => ({ success: true })),
  addRemoteServer: vi.fn(() => ({ success: true })),
  updateLocalServer: vi.fn(() => ({ success: true })),
  updateRemoteServer: vi.fn(() => ({ success: true })),
};

const mockClientService = {
  readClientConfig: vi.fn(),
};

vi.mock("../src/services/config.service.js", () => ({
  getConfigService: (): typeof mockConfigService => mockConfigService,
}));

vi.mock("../src/services/client.service.js", () => ({
  getClientService: (): typeof mockClientService => mockClientService,
}));

describe("ImportExportService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("parses mcpsm formatted payloads with local and remote servers", () => {
    const service = new ImportExportService();
    const parsed = service.parseImportData({
      servers: [{ id: "local1", name: "Local", command: "node", args: [] }],
      remoteServers: [{ id: "remote1", name: "Remote", url: "http://localhost", type: "http" }],
    });

    expect(parsed?.format).toBe("mcpsm");
    expect(parsed?.servers).toHaveLength(2);
    expect(parsed?.servers?.find((s) => s.serverType === "remote")?.url).toBe("http://localhost");
  });

  it("detects conflicts when incoming servers differ from existing ones", () => {
    const service = new ImportExportService();
    mockConfigService.findLocalServer.mockReturnValue({
      id: "local1",
      name: "Existing",
      command: "old",
      args: [],
      disabled: false,
    });

    const conflicts = service.detectConflicts([
      {
        id: "local1",
        name: "Incoming",
        serverType: "local",
        command: "new",
        args: [],
      },
    ]);

    expect(conflicts.conflicts).toHaveLength(1);
    expect(conflicts.noConflicts).toHaveLength(0);
  });

  it("reports and drops command-backed credentials when importing from a client", () => {
    mockClientService.readClientConfig.mockReturnValue({
      mcpServers: {
        remote: {
          url: "https://remote.test/mcp",
          bearerTokenCommand: [process.execPath, "helper.js"],
        },
      },
    });
    const result = new ImportExportService().importFromClient("cursor");
    expect(result).toMatchObject({
      success: true,
      warnings: ["Ignored a credential command in the import. Configure it locally."],
      servers: [{ id: "remote", serverType: "remote" }],
    });
    expect(result.servers?.[0]).not.toHaveProperty("bearerTokenCommand");
  });

  it("merges local servers with decisions and combines environment variables", () => {
    const service = new ImportExportService();
    mockConfigService.findLocalServer.mockReturnValue({
      id: "local1",
      name: "Existing",
      command: "old",
      args: ["--old"],
      env: { FOO: "1" },
    });

    const decisions = new Map([["local1", "merge" as const]]);
    const result = service.mergeServersWithDecisions(
      [
        {
          id: "local1",
          name: "Incoming",
          serverType: "local",
          command: "new",
          args: ["--new"],
          env: { BAR: "2" },
        },
      ],
      decisions
    );

    expect(result.merged).toBe(1);
    expect(mockConfigService.updateLocalServer).toHaveBeenCalledWith(
      "local1",
      expect.objectContaining({
        name: "Incoming",
        command: "new",
        args: ["--new"],
        env: { FOO: "1", BAR: "2" },
      })
    );
  });
});
