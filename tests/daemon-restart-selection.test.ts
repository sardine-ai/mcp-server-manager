/**
 * Daemon restart selection tests
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { DaemonService } from "../src/services/daemon.service.js";
import { resetConfigService } from "../src/services/config.service.js";

describe("Restart preserving the daemon selection", () => {
  let root: string;
  let service: DaemonService;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-restart-"));
    vi.stubEnv("MCP_MANAGER_CONFIG_DIR", path.join(root, "default"));
    resetConfigService();
    service = new DaemonService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetConfigService();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("repasses the daemon's explicit selection to the new process", async () => {
    vi.spyOn(service, "isDaemonRunning").mockReturnValue({ running: true, pid: 4321 });
    vi.spyOn(service, "checkHealth").mockResolvedValue({
      status: "ok",
      selection: ["filesystem", "remote:github"],
    });
    const stop = vi.spyOn(service, "stopDaemon").mockResolvedValue({ success: true });
    const start = vi.spyOn(service, "startDaemon").mockResolvedValue({ success: true, pid: 4322 });

    await service.restartDaemonSafely();

    expect(stop).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(["filesystem", "remote:github"]);
  });

  it("starts with the saved selection when the daemon reports none", async () => {
    vi.spyOn(service, "isDaemonRunning").mockReturnValue({ running: true, pid: 4321 });
    vi.spyOn(service, "checkHealth").mockResolvedValue({ status: "ok" });
    vi.spyOn(service, "stopDaemon").mockResolvedValue({ success: true });
    const start = vi.spyOn(service, "startDaemon").mockResolvedValue({ success: true, pid: 4322 });

    await service.restartDaemonSafely();

    expect(start).toHaveBeenCalledWith(undefined);
  });
});
