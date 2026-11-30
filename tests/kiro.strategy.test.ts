import { describe, it, expect } from "vitest";
import { KiroStrategy } from "../src/services/clients/kiro.strategy.js";

describe("KiroStrategy", () => {
  it("uses the Kiro MCP config path", () => {
    const strategy = new KiroStrategy();
    const configPath = strategy.getPrimaryConfigPath(
      process.platform as "darwin" | "win32" | "linux"
    );

    expect(configPath).toContain(".kiro");
    expect(configPath).toContain("mcp.json");
  });

  it("builds a direct URL gateway config", () => {
    const strategy = new KiroStrategy();
    const gateway = strategy.buildGatewayConfig(8850, "dev");

    expect(gateway.url).toBe("http://localhost:8850/mcp/dev");
    expect(gateway.command).toBeUndefined();
  });

  it("sends the gateway token as a header", () => {
    const gateway = new KiroStrategy().buildGatewayConfig(8850, undefined, {
      token: "gateway-token",
      configDir: "/tmp/mcpsm",
    });

    expect(gateway).toEqual({
      url: "http://localhost:8850/mcp",
      headers: { "x-mcpsm-gateway-token": "gateway-token" },
    });
  });

  it("keeps custom headers when replacing the gateway token", () => {
    const updated = new KiroStrategy().addGateway(
      {
        mcpServers: {
          mcpsm: {
            url: "http://localhost:8850/mcp",
            headers: { "x-extra": "1", "x-mcpsm-gateway-token": "old" },
          },
        },
      },
      8851,
      undefined,
      { token: "new-token", configDir: "/tmp/mcpsm" }
    );

    expect(updated.mcpServers?.mcpsm).toEqual({
      url: "http://localhost:8851/mcp",
      headers: { "x-extra": "1", "x-mcpsm-gateway-token": "new-token" },
    });
  });
});
