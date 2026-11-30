import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { resetConfigService } from "../src/services/config.service.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-gateway-auth-"));
const configDir = path.join(home, ".mcp-manager");
const tokenFile = path.join(configDir, "gateway-token.json");

const mocks = vi.hoisted(() => ({ updateConnectedGateways: vi.fn((): string[] => []) }));

vi.mock("../src/services/client-config-sync.service.js", () => ({
  updateConnectedGateways: mocks.updateConnectedGateways,
  currentGatewayAuth: vi.fn(),
}));

let auth: typeof import("../src/services/gateway-auth.service.js");
let tokens: typeof import("../src/services/gateway-token.service.js");

beforeAll(async () => {
  process.env.HOME = home;
  process.env.MCP_MANAGER_CONFIG_DIR = configDir;
  auth = await import("../src/services/gateway-auth.service.js");
  tokens = await import("../src/services/gateway-token.service.js");
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.MCP_MANAGER_CONFIG_DIR = configDir;
  resetConfigService();
  mocks.updateConnectedGateways.mockReset().mockReturnValue([]);
  fs.rmSync(tokenFile, { force: true });
});

describe("ensureGatewayAuth", () => {
  it("creates the token and writes it into the connected clients", () => {
    expect(auth.ensureGatewayAuth()).toEqual([]);

    expect(tokens.readGatewayToken()).toMatch(/^[0-9a-f]{64}$/);
    expect(mocks.updateConnectedGateways).toHaveBeenCalledTimes(1);
    expect(tokens.isGatewayTokenSynced()).toBe(true);
  });

  it("leaves clients alone when they already carry the token", () => {
    auth.ensureGatewayAuth();
    mocks.updateConnectedGateways.mockClear();

    expect(auth.ensureGatewayAuth()).toEqual([]);
    expect(mocks.updateConnectedGateways).not.toHaveBeenCalled();
  });

  it("returns the warnings and retries on the next start", () => {
    mocks.updateConnectedGateways.mockReturnValue(["/home/zed.json: Reconnect zed"]);

    expect(auth.ensureGatewayAuth()).toEqual(["/home/zed.json: Reconnect zed"]);
    expect(tokens.isGatewayTokenSynced()).toBe(false);
  });

  it("does not rewrite global clients from a non-default config dir", () => {
    process.env.MCP_MANAGER_CONFIG_DIR = path.join(home, "elsewhere");
    resetConfigService();

    expect(auth.ensureGatewayAuth()).toEqual([]);
    expect(mocks.updateConnectedGateways).not.toHaveBeenCalled();
  });
});
