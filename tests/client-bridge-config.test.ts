import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import TOML from "@iarna/toml";
import { AntigravityStrategy } from "../src/services/clients/antigravity.strategy.js";
import { ClaudeCodeStrategy } from "../src/services/clients/claude-code.strategy.js";
import { CodexStrategy } from "../src/services/clients/codex.strategy.js";
import { CursorStrategy } from "../src/services/clients/cursor.strategy.js";
import { KiroStrategy } from "../src/services/clients/kiro.strategy.js";
import { OpenCodeStrategy } from "../src/services/clients/opencode.strategy.js";
import { ZedStrategy } from "../src/services/clients/zed.strategy.js";

const CLI = path.resolve("bin/cli.js");
const BRIDGE = { command: process.execPath, args: [CLI, "bridge", "http://localhost:8850/mcp"] };

describe("client gateway entries", () => {
  let root: string;
  let home: string;

  const write = (file: string, contents: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-bridge-config-"));
    home = path.join(root, "home");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubEnv("PATH", "");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe("Antigravity global config path", () => {
    it("uses ~/.gemini/config/mcp_config.json and the mcpServers command format", () => {
      write(path.join(home, ".gemini/config/.migrated"), "");
      write(path.join(home, ".gemini/antigravity/installation_id"), "x");
      const strategy = new AntigravityStrategy();
      const configPath = path.join(home, ".gemini/config/mcp_config.json");

      expect(strategy.getEffectiveConfigPath("darwin")).toBe(configPath);
      expect(strategy.isInstalled("darwin")).toBe(true);
      expect(strategy.connect(8850).success).toBe(true);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
        mcpServers: { mcpsm: BRIDGE },
      });
      expect(fs.existsSync(path.join(home, ".antigravity"))).toBe(false);
    });

    it("keeps using an existing ~/.gemini/antigravity/mcp_config.json from older builds", () => {
      const legacy = path.join(home, ".gemini/antigravity/mcp_config.json");
      write(legacy, '{"mcpServers":{"other":{"command":"node"}}}');
      const strategy = new AntigravityStrategy();

      expect(strategy.getEffectiveConfigPath("darwin")).toBe(legacy);
      expect(strategy.isInstalled("linux")).toBe(true); // no app bundle or executable needed
      expect(strategy.connect(8850).success).toBe(true);
      expect(JSON.parse(fs.readFileSync(legacy, "utf8")).mcpServers).toEqual({
        other: { command: "node" },
        mcpsm: BRIDGE,
      });
    });

    it("prefers the current file when both exist, and defaults to it when neither does", () => {
      const current = path.join(home, ".gemini/config/mcp_config.json");
      expect(new AntigravityStrategy().getEffectiveConfigPath("linux")).toBe(current);
      write(path.join(home, ".gemini/antigravity/mcp_config.json"), "{}");
      write(current, "{}");
      expect(new AntigravityStrategy().getEffectiveConfigPath("linux")).toBe(current);
    });
  });

  it("writes a stdio bridge to ~/.claude.json, keeping Claude Code's other settings", () => {
    const configPath = path.join(home, ".claude.json");
    write(
      configPath,
      JSON.stringify({
        numStartups: 3,
        projects: { "/x": { mcpServers: {} } },
        mcpServers: { mcpsm: { type: "http", url: "http://localhost:8850/mcp" } },
      })
    );

    expect(new ClaudeCodeStrategy().connect(8850).success).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      numStartups: 3,
      projects: { "/x": { mcpServers: {} } },
      mcpServers: { mcpsm: BRIDGE },
    });
  });

  it("writes a stdio bridge to ~/.codex/config.toml", () => {
    const configPath = path.join(home, ".codex/config.toml");
    write(configPath, 'model = "gpt"\n[mcp_servers.mcpsm]\nurl = "http://localhost:8850/mcp"\n');

    expect(new CodexStrategy().connect(8850).success).toBe(true);
    expect(TOML.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      model: "gpt",
      mcp_servers: { mcpsm: BRIDGE },
    });
  });

  it("passes Cursor's workspace folder to the bridge", () => {
    expect(new CursorStrategy().buildGatewayConfig(8850, "dev")).toEqual({
      command: process.execPath,
      args: [CLI, "bridge", "http://localhost:8850/mcp/dev", "--cwd", "${workspaceFolder}"],
    });
  });

  it("writes the config dir into the bridge only when it is not the default one", () => {
    const defaultDir = path.join(process.env.HOME || process.env.USERPROFILE || "", ".mcp-manager");
    const auth = { token: "gateway-token", configDir: defaultDir };
    expect(new ClaudeCodeStrategy().buildGatewayConfig(8850, undefined, auth)).toEqual(BRIDGE);

    const custom = { token: "gateway-token", configDir: "/custom/mcpsm" };
    expect(new ClaudeCodeStrategy().buildGatewayConfig(8850, undefined, custom)).toEqual({
      ...BRIDGE,
      env: { MCP_MANAGER_CONFIG_DIR: "/custom/mcpsm" },
    });
  });

  it("replaces an earlier config dir instead of adding a second one", () => {
    const older = {
      mcpServers: {
        mcpsm: { ...BRIDGE, env: { MCP_MANAGER_CONFIG_DIR: "/old/mcpsm", KEEP: "1" } },
      },
    };
    const updated = new ClaudeCodeStrategy().addGateway(older, 8850, undefined, {
      token: "gateway-token",
      configDir: "/custom/mcpsm",
    });

    expect(updated.mcpServers?.mcpsm).toEqual({
      ...BRIDGE,
      env: { KEEP: "1", MCP_MANAGER_CONFIG_DIR: "/custom/mcpsm" },
    });
  });

  it("gives OpenCode the config dir as environment, since it spells env that way", () => {
    expect(
      new OpenCodeStrategy().buildGatewayConfig(8850, undefined, {
        token: "gateway-token",
        configDir: "/custom/mcpsm",
      })
    ).toEqual({
      type: "local",
      command: [process.execPath, CLI, "bridge", "http://localhost:8850/mcp"],
      environment: { MCP_MANAGER_CONFIG_DIR: "/custom/mcpsm" },
    });
  });

  it("keeps a config that holds the gateway token readable by its owner only", () => {
    const auth = { token: "gateway-token", configDir: "/custom/mcpsm" };

    const kiro = new KiroStrategy();
    const kiroPath = path.join(home, ".kiro/settings/mcp.json");
    expect(kiro.writeConfig(kiro.addGateway({}, 8850, undefined, auth))).toBe(true);

    const zed = new ZedStrategy();
    const zedPath = zed.getEffectiveConfigPath(process.platform as "darwin" | "linux" | "win32");
    expect(zed.writeConfig(zed.addGateway({ context_servers: {} }, 8850, undefined, auth))).toBe(
      true
    );

    if (process.platform !== "win32" && zedPath) {
      expect(fs.statSync(kiroPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(zedPath).mode & 0o777).toBe(0o600);
    }
  });

  it("runs the CLI with Node directly, so clients without node or mcpsm on PATH can start it", () => {
    const { command, args } = new CodexStrategy().buildGatewayConfig(8850);
    const run = spawnSync(command as string, [(args as string[])[0], "--version"], {
      env: { ...process.env, PATH: "", MCP_MANAGER_CONFIG_DIR: root },
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
