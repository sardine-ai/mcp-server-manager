/**
 * Version report tests
 */

import { describe, it, expect } from "vitest";
import { evaluateCliUpdate, evaluateDaemonVersion } from "../src/shared/version-report.js";

describe("evaluateDaemonVersion", () => {
  it("passes when the daemon is not running", () => {
    expect(evaluateDaemonVersion("2.8.0", { running: false })).toEqual({
      status: true,
      info: "not running",
    });
  });

  it("passes when the daemon version matches the CLI", () => {
    expect(evaluateDaemonVersion("2.8.0", { running: true, version: "2.8.0" })).toEqual({
      status: true,
      info: "v2.8.0",
    });
  });

  it("holds the verdict while the daemon is not responding", () => {
    expect(evaluateDaemonVersion("2.8.0", { running: true, healthy: false })).toEqual({
      status: true,
      info: "not responding yet",
    });
  });

  it("flags a daemon that reports no version", () => {
    const result = evaluateDaemonVersion("2.8.0", { running: true });

    expect(result.status).toBe(false);
    expect(result.info).toBe("daemon is older than this CLI (v2.8.0)");
  });

  it("flags a daemon running a different version", () => {
    const result = evaluateDaemonVersion("2.8.0", { running: true, version: "2.7.0" });

    expect(result.status).toBe(false);
    expect(result.info).toBe("CLI v2.8.0, daemon v2.7.0");
  });
});

describe("evaluateCliUpdate", () => {
  it("passes when the CLI is up to date", () => {
    expect(
      evaluateCliUpdate({
        latest: "2.8.0",
        hasUpdate: false,
        installCommand: "npm install -g mcp-server-manager",
      })
    ).toEqual({ status: true, info: "up to date" });
  });

  it("shows the available version and install command", () => {
    const result = evaluateCliUpdate({
      latest: "2.9.0",
      hasUpdate: true,
      installCommand: "npm install -g mcp-server-manager",
    });

    expect(result.status).toBe(false);
    expect(result.info).toContain("v2.9.0 available");
    expect(result.info).toContain("npm install -g mcp-server-manager");
  });
});
