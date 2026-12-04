import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { stripVTControlCharacters as stripAnsi } from "util";
import { Command } from "commander";
import { registerToolsCommands } from "../src/cli/commands/tools.cmd.js";
import { resetConfigService } from "../src/services/config.service.js";
import { getDaemonService, resetDaemonService } from "../src/services/daemon.service.js";

const CLI = "node bin/cli.js";
vi.setConfig({ testTimeout: process.platform === "win32" ? 20000 : 10000 });

describe("CLI tools enable/disable share one filter state", () => {
  let testConfigDir: string;
  let filtersPath: string;

  beforeEach(() => {
    testConfigDir = path.join(os.tmpdir(), `mcpsm-cli-tools-${Date.now()}-${Math.random()}`);
    filtersPath = path.join(testConfigDir, "tool-filters.json");

    fs.mkdirSync(testConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(testConfigDir, "config.json"),
      JSON.stringify({
        servers: [{ id: "demo", name: "demo", command: "node", args: ["server.js"] }],
        remoteServers: [],
        port: 8850,
      })
    );
    fs.writeFileSync(
      filtersPath,
      JSON.stringify({
        demo: {
          allTools: ["read", "delete"],
          enabled: ["read", "delete"],
          disabledTools: [],
          totalTokens: 20,
          toolsData: {
            read: { tokens: 10, annotations: { readOnlyHint: true } },
            delete: { tokens: 10, annotations: { destructiveHint: true } },
          },
        },
      })
    );
  });

  afterEach(() => {
    fs.rmSync(testConfigDir, { recursive: true, force: true });
  });

  const run = (args: string): string =>
    execSync(`${CLI} ${args}`, {
      cwd: process.cwd(),
      env: { ...process.env, MCP_MANAGER_CONFIG_DIR: testConfigDir },
      stdio: "pipe",
    }).toString();

  const readDisabledTools = (): string[] =>
    JSON.parse(fs.readFileSync(filtersPath, "utf8")).demo.disabledTools;

  const toolStatus = (name: string): string | undefined =>
    stripAnsi(run("tools list demo --all"))
      .split("\n")
      .find((line) => line.includes(` ${name}`))
      ?.match(/- (enabled|disabled)/)?.[1];

  it("re-enables a single tool after its group was disabled", () => {
    run("tools disable demo --destructive");
    expect(readDisabledTools()).toEqual(["delete"]);

    const output = run("tools enable demo delete");

    expect(output).not.toContain("already enabled");
    expect(readDisabledTools()).toEqual([]);
    expect(toolStatus("delete")).toBe("enabled");
  });

  it("re-enables everything after a group was disabled", () => {
    run("tools disable demo --destructive");

    run("tools enable demo --all");

    expect(readDisabledTools()).toEqual([]);
    expect(toolStatus("read")).toBe("enabled");
    expect(toolStatus("delete")).toBe("enabled");
  });

  it("disables a single tool in the same state the gateway reads", () => {
    run("tools disable demo delete");

    expect(readDisabledTools()).toEqual(["delete"]);
    expect(toolStatus("delete")).toBe("disabled");
  });

  it("disables all tools in the same state the gateway reads", () => {
    run("tools disable demo --all");

    expect(readDisabledTools()).toEqual(["read", "delete"]);
  });

  it.each(["stopped", "running", "exits during refresh"])(
    "saves tool filters before refresh (%s)",
    async (daemonState) => {
      vi.stubEnv("MCP_MANAGER_CONFIG_DIR", testConfigDir);
      const daemon = getDaemonService();
      vi.spyOn(daemon, "isDaemonRunning").mockReturnValue(
        daemonState === "stopped" ? { running: false } : { running: true, pid: 12345 }
      );
      let disabledAtSignal: string[] | undefined;
      const signal = vi.spyOn(process, "kill").mockImplementation(() => {
        disabledAtSignal = readDisabledTools();
        if (daemonState === "exits during refresh") throw new Error("ESRCH");
        return true;
      });

      try {
        const program = new Command();
        registerToolsCommands(program);
        await program.parseAsync(["tools", "disable", "demo", "delete"], { from: "user" });

        expect(readDisabledTools()).toEqual(["delete"]);
        expect(daemon.isDaemonRunning).toHaveBeenCalledOnce();
        if (daemonState === "stopped") {
          expect(signal).not.toHaveBeenCalled();
        } else {
          expect(signal).toHaveBeenCalledExactlyOnceWith(12345, "SIGUSR1");
          expect(disabledAtSignal).toEqual(["delete"]);
        }
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        resetDaemonService();
        resetConfigService();
      }
    }
  );

  it("counts enabled tools in the summary from the same state", () => {
    run("tools disable demo --destructive");

    expect(stripAnsi(run("tools list"))).toContain("demo - 1/2 enabled");
  });

  it("prints tool kinds and enabled state as JSON for a server", () => {
    run("tools disable demo --destructive");

    const output = JSON.parse(run("tools list demo --all --json"));

    expect(output.tools).toEqual([
      expect.objectContaining({ name: "read", enabled: true, kind: "read-only" }),
      expect.objectContaining({ name: "delete", enabled: false, kind: "destructive" }),
    ]);
  });

  it("prints enabled counts as JSON in the servers summary", () => {
    run("tools disable demo --destructive");

    const output = JSON.parse(run("tools list --json"));

    expect(output.servers).toEqual([
      expect.objectContaining({ id: "demo", toolCount: 2, enabledCount: 1 }),
    ]);
  });

  it("retains aggregate-only token data in the tokens command", () => {
    const filters = JSON.parse(fs.readFileSync(filtersPath, "utf8"));
    delete filters.demo.toolsData;
    filters.demo.disabledTools = ["delete"];
    fs.writeFileSync(filtersPath, JSON.stringify(filters));

    const output = JSON.parse(run("tokens --detailed --json"));
    expect(output.grandTotal).toBe(20);
    expect(output.servers[0]).toMatchObject({ id: "demo", totalTokens: 20 });
    expect(output.servers[0].tools).toBeUndefined();
  });

  it("uses enabled token totals across listings and keeps disabled tool details", () => {
    const configPath = path.join(testConfigDir, "config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    config.remoteServers.push({
      id: "remote",
      name: "remote",
      type: "http",
      url: "https://example.test/mcp",
    });
    fs.writeFileSync(configPath, JSON.stringify(config));
    const filters = JSON.parse(fs.readFileSync(filtersPath, "utf8"));
    filters["remote:remote"] = {
      allTools: ["one", "two"],
      disabledTools: ["two"],
      toolsData: { one: { tokens: 4 }, two: { tokens: 6 } },
      totalTokens: 10,
    };
    fs.writeFileSync(filtersPath, JSON.stringify(filters));
    run("tools disable demo delete");

    const list = JSON.parse(run("list --json"));
    expect(list.servers[0].tokens).toBe(10);
    expect(list.remoteServers[0].tokens).toBe(4);
    const summary = JSON.parse(run("tools list --json"));
    expect(summary.servers.map((server: { totalTokens: number }) => server.totalTokens)).toEqual([
      10, 4,
    ]);
    expect(JSON.parse(run("tools list demo --all --json")).totalTokens).toBe(10);
    const tokens = JSON.parse(run("tokens --detailed --json"));
    expect(tokens.grandTotal).toBe(14);
    expect(tokens.servers[0].tools).toEqual([
      { name: "read", tokens: 10, enabled: true },
      { name: "delete", tokens: 10, enabled: false },
    ]);
    expect(stripAnsi(run("tokens --detailed"))).toContain("delete: 10 (disabled)");
  });
});
