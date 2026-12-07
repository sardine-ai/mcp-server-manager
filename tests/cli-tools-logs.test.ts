import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const CLI = "node bin/cli.js";

describe("CLI tools logs", () => {
  let testConfigDir: string;

  beforeEach(() => {
    testConfigDir = path.join(os.tmpdir(), `mcpsm-cli-logs-${Date.now()}-${Math.random()}`);
    fs.mkdirSync(path.join(testConfigDir, "logs"), { recursive: true });
    fs.writeFileSync(
      path.join(testConfigDir, "config.json"),
      JSON.stringify({
        servers: [],
        remoteServers: [{ id: "notion", name: "Notion", type: "http", url: "https://mcp.test" }],
        port: 8850,
      })
    );
    fs.writeFileSync(
      path.join(testConfigDir, "logs", "server-events.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-12-07T10:00:00.000Z",
        serverId: "remote:notion",
        source: "auth",
        level: "error",
        message: "OAuth refresh failed: invalid_grant (HTTP 400)",
      })}\n`
    );
  });

  afterEach(() => {
    fs.rmSync(testConfigDir, { recursive: true, force: true });
  });

  const run = (args: string): string =>
    execSync(`${CLI} ${args}`, {
      cwd: process.cwd(),
      env: { ...process.env, MCP_MANAGER_CONFIG_DIR: testConfigDir },
      encoding: "utf8",
    });

  it("prints recent server events", () => {
    expect(run("tools logs notion")).toContain("[auth] OAuth refresh failed: invalid_grant");
  });

  it("prints server events as JSON", () => {
    const events = JSON.parse(run("tools logs notion --json"));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      serverId: "remote:notion",
      source: "auth",
      level: "error",
    });
  });
});
