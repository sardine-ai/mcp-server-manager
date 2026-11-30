import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-client-sync-"));

const mocks = vi.hoisted(() => {
  const strategy = {
    getEffectiveConfigPath: vi.fn(() => "/clients/mock.json"),
    readConfigForUpdate: vi.fn(() => ({}) as Record<string, unknown> | null),
    getGatewayKeys: vi.fn(() => ["mcpsm", "mcpsm-dev"]),
    addGateway: vi.fn((config: Record<string, unknown>) => config),
    writeConfig: vi.fn(() => true),
  };

  return {
    strategy,
    getClientStrategy: vi.fn(() => strategy),
    getRegisteredClientIds: vi.fn(() => ["mock"] as string[]),
    projectConnections: [] as { clientId: string; projectDir: string }[],
  };
});

vi.mock("../src/services/clients/index.js", () => ({
  getClientStrategy: mocks.getClientStrategy,
  getRegisteredClientIds: mocks.getRegisteredClientIds,
}));

vi.mock("../src/services/project-connections.service.js", () => ({
  ProjectConnectionsService: class {
    list() {
      return mocks.projectConnections;
    }
  },
}));

let sync: typeof import("../src/services/client-config-sync.service.js");

beforeAll(async () => {
  process.env.MCP_MANAGER_CONFIG_DIR = configDir;
  fs.writeFileSync(
    path.join(configDir, "gateway-token.json"),
    JSON.stringify({ token: "gateway-token", clientsSynced: false })
  );
  sync = await import("../src/services/client-config-sync.service.js");
});

afterAll(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.projectConnections = [];
  mocks.strategy.readConfigForUpdate.mockReturnValue({});
  mocks.strategy.writeConfig.mockReturnValue(true);
});

describe("updateConnectedGateways", () => {
  it("rewrites every gateway entry of every client and project", () => {
    mocks.projectConnections = [{ clientId: "mock", projectDir: "/project" }];

    expect(sync.updateConnectedGateways()).toEqual([]);

    const auth = { token: "gateway-token", configDir };
    expect(mocks.strategy.addGateway).toHaveBeenCalledWith({}, 8850, undefined, auth);
    expect(mocks.strategy.addGateway).toHaveBeenCalledWith({}, 8850, "dev", auth);
    expect(mocks.strategy.writeConfig).toHaveBeenCalledTimes(2);
  });

  it("warns about a project whose config is missing, without touching the others", () => {
    mocks.projectConnections = [{ clientId: "mock", projectDir: "/project" }];
    mocks.strategy.readConfigForUpdate.mockReturnValueOnce({}).mockReturnValueOnce(null);

    const warnings = sync.updateConnectedGateways();

    expect(warnings).toEqual([
      "/clients/mock.json: config is missing. Reconnect mock in /project when it is available.",
    ]);
    expect(mocks.strategy.writeConfig).toHaveBeenCalledTimes(1);
  });

  it("warns when a client config cannot be written", () => {
    mocks.strategy.writeConfig.mockReturnValue(false);

    expect(sync.updateConnectedGateways()).toEqual([
      "/clients/mock.json: Failed to write config. Reconnect mock globally to update its gateway entry.",
    ]);
  });
});
