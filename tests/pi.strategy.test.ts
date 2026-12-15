import { describe, it, expect } from "vitest";
import { PiStrategy } from "../src/services/clients/pi.strategy.js";

describe("PiStrategy", () => {
  it("uses the Pi MCP config path", () => {
    const strategy = new PiStrategy();
    const configPath = strategy.getPrimaryConfigPath(
      process.platform as "darwin" | "win32" | "linux"
    );

    expect(configPath).toContain(".pi/agent");
    expect(configPath).toContain("mcp.json");
  });

  it("uses .pi/mcp.json for project connections", () => {
    const strategy = new PiStrategy("/tmp/project");

    expect(strategy.paths.project).toBe(".pi/mcp.json");
    expect(strategy.getPrimaryConfigPath(process.platform as "darwin" | "win32" | "linux")).toBe(
      "/tmp/project/.pi/mcp.json"
    );
  });

  it("builds a direct URL gateway config without a type field", () => {
    const strategy = new PiStrategy();
    const gateway = strategy.buildGatewayConfig(8850, "dev");

    expect(gateway).toEqual({ url: "http://localhost:8850/mcp/dev" });
  });
});
