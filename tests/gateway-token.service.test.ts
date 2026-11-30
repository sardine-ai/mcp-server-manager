import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-gateway-token-"));
const tokenFile = path.join(configDir, "gateway-token.json");
let tokens: typeof import("../src/services/gateway-token.service.js");

beforeAll(async () => {
  // The config service reads this when it is first used, which happens below
  process.env.MCP_MANAGER_CONFIG_DIR = configDir;
  tokens = await import("../src/services/gateway-token.service.js");
});

afterAll(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe("gateway token store", () => {
  it("creates the token once, readable only by its owner", () => {
    expect(tokens.readGatewayToken()).toBeNull();

    const created = tokens.ensureGatewayToken();
    expect(created.created).toBe(true);
    expect(created.token).toMatch(/^[0-9a-f]{64}$/);
    expect(tokens.readGatewayToken()).toBe(created.token);
    expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);

    expect(tokens.ensureGatewayToken()).toEqual({ token: created.token, created: false });
  });

  it("remembers that connected clients carry the token", () => {
    expect(tokens.isGatewayTokenSynced()).toBe(false);

    tokens.markGatewayTokenSynced();
    expect(tokens.isGatewayTokenSynced()).toBe(true);

    const stored = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
    expect(stored).toEqual({ token: tokens.readGatewayToken(), clientsSynced: true });
  });

  it("creates a new token when the file cannot be read", () => {
    fs.writeFileSync(tokenFile, "{not json");

    expect(tokens.readGatewayToken()).toBeNull();
    const created = tokens.ensureGatewayToken();
    expect(created.created).toBe(true);
    expect(created.token).toMatch(/^[0-9a-f]{64}$/);
    expect(tokens.readGatewayToken()).toBe(created.token);
  });

  it("matches tokens only when they are identical and one is stored", () => {
    expect(tokens.gatewayTokensMatch("abc", "abc")).toBe(true);
    expect(tokens.gatewayTokensMatch("abc", "abd")).toBe(false);
    expect(tokens.gatewayTokensMatch("abc", "abcd")).toBe(false);
    expect(tokens.gatewayTokensMatch("", "abc")).toBe(false);
    expect(tokens.gatewayTokensMatch("abc", "")).toBe(false);
  });
});
