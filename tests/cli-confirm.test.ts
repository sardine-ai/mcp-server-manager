import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

const mocks = vi.hoisted(() => ({
  question: vi.fn(),
  close: vi.fn(),
  createInterface: vi.fn(),
  deleteServer: vi.fn(() => ({ success: true })),
  deleteProfile: vi.fn(() => ({ success: true })),
  changeGatewayPort: vi.fn(async () => ({ success: true, warnings: [] })),
  resetSettings: vi.fn(),
}));

vi.mock("node:readline/promises", () => ({ createInterface: mocks.createInterface }));
vi.mock("../src/services/config.service.js", () => ({
  getConfigService: () => ({
    findServer: () => ({ server: { id: "example", name: "Example" }, type: "local" }),
    deleteServer: mocks.deleteServer,
  }),
}));
vi.mock("../src/services/profile.service.js", () => ({
  getProfileService: () => ({ delete: mocks.deleteProfile }),
}));
vi.mock("../src/services/settings.service.js", () => ({
  getSettingsService: () => ({
    getInfo: () => ({ port: { default: 8850 } }),
    reset: mocks.resetSettings,
  }),
}));
vi.mock("../src/services/gateway-port.service.js", () => ({
  changeGatewayPort: mocks.changeGatewayPort,
}));

import { registerServerCommands } from "../src/cli/commands/server.cmd.js";
import { registerProfileCommands } from "../src/cli/commands/profile.cmd.js";
import { registerSettingsCommands } from "../src/cli/commands/settings.cmd.js";

const commands = [
  { name: "remove server", args: ["remove", "example"], action: mocks.deleteServer },
  { name: "delete profile", args: ["profile", "delete", "example"], action: mocks.deleteProfile },
  { name: "reset settings", args: ["settings", "reset"], action: mocks.changeGatewayPort },
];

describe("destructive CLI confirmations", () => {
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

  async function run(args: string[]) {
    const program = new Command();
    registerServerCommands(program);
    registerProfileCommands(program);
    registerSettingsCommands(program);
    await program.parseAsync(args, { from: "user" });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createInterface.mockReturnValue({ question: mocks.question, close: mocks.close });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
  });

  afterEach(() => {
    if (originalIsTTY) Object.defineProperty(process.stdin, "isTTY", originalIsTTY);
    else Reflect.deleteProperty(process.stdin, "isTTY");
    vi.restoreAllMocks();
  });

  it.each(commands)(
    "refuses $name without --yes on non-interactive input",
    async ({ args, action }) => {
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      await expect(run(args)).rejects.toThrow("exit");
      expect(process.exit).toHaveBeenCalledWith(1);
      expect(action).not.toHaveBeenCalled();
      expect(mocks.createInterface).not.toHaveBeenCalled();
    }
  );

  it.each(commands)("allows $name with --yes without a prompt", async ({ args, action }) => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    await run([...args, "--yes"]);
    expect(action).toHaveBeenCalledOnce();
    expect(mocks.createInterface).not.toHaveBeenCalled();
  });

  it.each(commands)("cancels $name for an empty or negative answer", async ({ args, action }) => {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    for (const answer of ["", "n"]) {
      mocks.question.mockResolvedValueOnce(answer);
      await run(args);
    }
    expect(action).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });

  it.each(commands)("performs $name after confirmation", async ({ args, action }) => {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    mocks.question.mockResolvedValueOnce(" Y ");
    await run(args);
    expect(action).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
  });
});
