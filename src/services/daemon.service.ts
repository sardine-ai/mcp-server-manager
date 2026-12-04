/**
 * Daemon service - manages gateway daemon process
 */

import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "node:url";
import { spawn, execSync, ChildProcess } from "child_process";
import { ofetch } from "ofetch";
import { getConfigService } from "./config.service.js";
import { getEnvironmentService } from "./environment.service.js";
import type { Result } from "../types/index.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("DaemonService");

export function resolveDaemonCliPath(moduleUrl: string) {
  let dir = path.dirname(fileURLToPath(moduleUrl));
  while (true) {
    const distCli = path.join(dir, "dist", "cli", "index.js");
    const binCli = path.join(dir, "bin", "cli.js");
    if (fs.existsSync(distCli)) return distCli;
    if (fs.existsSync(binCli)) return binCli;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("Could not locate the MCP Server Manager CLI");
    dir = parent;
  }
}

function escapeXml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function quoteSystemd(value: string) {
  return JSON.stringify(value.replaceAll("%", "%%"));
}

/** Health check configuration constants */
const HEALTH_CHECK_TIMEOUT_MS = 2000;
const REFRESH_HEALTH_CHECK_TIMEOUT_MS = 500;
const REFRESH_HEALTH_CHECK_RETRY_COUNT = 5;
const REFRESH_HEALTH_CHECK_RETRY_DELAY_MS = 100;
export const STARTUP_HEALTH_CHECK_MAX_ATTEMPTS = 30;
export const STARTUP_HEALTH_CHECK_INTERVAL_MS = 500;

/** How long startDaemon waits for a service-manager-started daemon to record its PID */
export const DAEMON_PID_POLL_ATTEMPTS = 20;
export const DAEMON_PID_POLL_INTERVAL_MS = 250;

/** Health check response from the daemon */
export interface DaemonHealthResponse {
  status: "ok" | "error";
  servers?: number;
  tools?: number;
  version?: string;
  selection?: string[];
  error?: string;
}

/** Daemon status */
export interface DaemonStatus {
  running: boolean;
  pid?: number;
  healthy?: boolean;
  health?: DaemonHealthResponse;
}

const DAEMON_START = /\bdaemon\s+start\b(.*)$/;
const FOREGROUND_FLAG = /(^|\s)(--foreground|-f)(\s|$)/;
/** The CLI itself, by its entry point or installed name, at the start of a word */
const CLI_ENTRY = /(^|[\s/"'])(mcpsm|cli\.(js|ts)|index\.(js|ts))(\s|["']|$)/;

/**
 * A process owns the gateway port only if it is the gateway itself. Any other app that
 * happens to listen on that port must never be adopted, signalled or killed.
 */
export function commandRunsMcpsmDaemon(command: string): boolean {
  const normalized = command.replace(/\\/g, "/");
  const args = normalized.match(DAEMON_START)?.[1];
  return args !== undefined && FOREGROUND_FLAG.test(args) && CLI_ENTRY.test(normalized);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Command line of a process, or null when `ps` cannot answer (missing tool, dead PID) */
function readProcessCommand(pid: number): string | null {
  try {
    return execSync(`ps -ww -o command= -p ${pid}`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** Daemon service class */
export class DaemonService {
  private configDir: string;
  private pidFile: string;
  private logFile: string;
  private logsDir: string;
  private restartLock: Promise<void>;

  constructor() {
    const configService = getConfigService();
    this.configDir = configService.getPaths().configDir;
    this.logsDir = path.join(this.configDir, "logs");
    this.pidFile = path.join(this.configDir, "daemon.pid");
    this.logFile = path.join(this.logsDir, "gateway.log");
    this.restartLock = Promise.resolve();

    this.ensureLogsDir();
  }

  /** Ensure logs directory exists */
  private ensureLogsDir(): void {
    if (!fs.existsSync(this.logsDir)) {
      fs.mkdirSync(this.logsDir, { recursive: true });
    }
  }

  /** Find PIDs of processes LISTENING on a specific port (not clients connected to it) */
  private findProcessesByPort(port: number): number[] {
    const pids: number[] = [];
    try {
      if (process.platform === "darwin" || process.platform === "linux") {
        // Use lsof to find processes LISTENING on the port (not clients)
        // -sTCP:LISTEN filters to only show processes in LISTEN state
        const output = execSync(`lsof -ti :${port} -sTCP:LISTEN`, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        const lines = output
          .trim()
          .split("\n")
          .filter((line) => line.trim());
        for (const line of lines) {
          const pid = parseInt(line.trim(), 10);
          if (!isNaN(pid) && pid > 0) {
            pids.push(pid);
          }
        }
      }
    } catch {
      // lsof returns non-zero exit code if no processes found, which is fine
      log.debug(`No processes found listening on port ${port}`);
    }
    return pids;
  }

  /** Kill a process and wait for it to terminate */
  private async killProcess(pid: number, signal: string = "SIGTERM"): Promise<boolean> {
    try {
      if (pid === process.pid) {
        log.warn(`Refusing to signal current process (PID: ${pid})`);
        return false;
      }
      process.kill(pid, signal as "SIGTERM" | "SIGKILL");

      // Wait for process to terminate (check every 100ms, max 5 seconds)
      for (let i = 0; i < 50; i++) {
        try {
          process.kill(pid, 0); // Check if process exists
          await new Promise((resolve) => setTimeout(resolve, 100));
        } catch {
          // Process no longer exists
          return true;
        }
      }

      // Process still running after SIGTERM, try SIGKILL
      if (signal === "SIGTERM") {
        log.warn(`Process ${pid} did not terminate with SIGTERM, trying SIGKILL`);
        return await this.killProcess(pid, "SIGKILL");
      }

      return false;
    } catch (error) {
      log.debug(`Error killing process ${pid}:`, error);
      return false;
    }
  }

  /** Whether a PID is the gateway daemon rather than another app that took its port */
  private isDaemonPid(pid: number): boolean {
    const command = readProcessCommand(pid);
    return command !== null && commandRunsMcpsmDaemon(command);
  }

  /** Record this process as the daemon: the file, not the port, is what stop and status trust */
  claimPidFile(): void {
    fs.writeFileSync(this.pidFile, String(process.pid));
  }

  /** Delete the PID file, but only while it still names the given process */
  clearPidFile(pid: number): void {
    try {
      if (this.readPidFile() !== pid) return;
      fs.unlinkSync(this.pidFile);
    } catch (error) {
      log.debug("Failed to remove PID file:", error);
    }
  }

  private readPidFile(): number | null {
    try {
      const pid = Number.parseInt(fs.readFileSync(this.pidFile, "utf8").trim(), 10);
      return pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  /** Check if daemon is running */
  isDaemonRunning(port = getConfigService().getPort()): DaemonStatus {
    // The daemon records its own PID, so that file is the identity. The port scan only
    // recovers a daemon started before this file existed, or with another config dir.
    const recorded = this.readPidFile();
    if (recorded !== null && this.isDaemonPid(recorded)) {
      return { running: true, pid: recorded };
    }
    if (recorded !== null) {
      log.debug(`PID file was stale (PID ${recorded} is not the daemon)`);
      this.clearPidFile(recorded);
    }

    const recovered = this.findProcessesByPort(port).find((pid) => this.isDaemonPid(pid));
    if (recovered === undefined) {
      log.debug(`No mcpsm daemon found for port ${port}`);
      return { running: false };
    }

    log.debug(`Found daemon on port ${port}: PID ${recovered}`);
    return { running: true, pid: recovered };
  }

  /** Check if any process is using the daemon port */
  private isPortInUse(port: number): boolean {
    const pids = this.findProcessesByPort(port);
    return pids.length > 0;
  }

  /**
   * Check daemon health by calling the /health endpoint.
   * This verifies the daemon's HTTP server is actually responding.
   */
  async checkHealth(timeoutMs = HEALTH_CHECK_TIMEOUT_MS): Promise<DaemonHealthResponse> {
    const configService = getConfigService();
    const port = configService.getPort();
    const url = `http://localhost:${port}/health`;

    try {
      const data = await ofetch<{
        status: string;
        servers?: number;
        tools?: number;
        version?: string;
        selection?: string[];
      }>(url, {
        timeout: timeoutMs,
        retry: 0,
      });

      return {
        status: data.status === "ok" ? "ok" : "error",
        servers: data.servers,
        tools: data.tools,
        version: data.version,
        selection: data.selection,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.debug(`Health check failed: ${message}`);

      if (message.includes("ECONNREFUSED")) {
        return { status: "error", error: "Connection refused - daemon not responding" };
      }
      if (message.includes("timeout") || message.includes("abort")) {
        return { status: "error", error: "Health check timed out" };
      }

      return { status: "error", error: message };
    }
  }

  /** Start daemon, optionally reproducing an explicitly selected server set */
  async startDaemon(serverIds?: string[]): Promise<Result & { pid?: number }> {
    const status = this.isDaemonRunning();
    if (status.running) {
      return { success: false, error: `Daemon already running (PID: ${status.pid})` };
    }

    // A launch selection cannot travel through the LaunchAgent/systemd unit, which has
    // fixed arguments; start it directly instead when one was captured
    const explicitSelection = serverIds && serverIds.length > 0 ? serverIds : undefined;

    if (!explicitSelection && this.runServiceManager("start")) {
      return this.waitForDaemonPid();
    }

    // Check if port is in use by any process
    // Retry a few times in case port is still being released
    const configService = getConfigService();
    const port = configService.getPort();

    // Try up to 3 times with delays
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      }

      if (!this.isPortInUse(port)) {
        break; // Port is free, proceed
      }

      if (attempt === 2) {
        // Last attempt failed, check what's using the port
        const pids = this.findProcessesByPort(port);
        // If no PIDs found, port might be in TIME_WAIT, try starting anyway
        if (pids.length === 0) {
          log.debug(
            `Port ${port} appears in use but no processes found, attempting to start anyway`
          );
          break;
        }
        return {
          success: false,
          error: `Port ${port} is already in use by process(es): ${pids.join(", ")}. Please stop the daemon first.`,
        };
      }
    }

    if (this.runServiceManager("start")) {
      return this.waitForDaemonPid();
    }

    const cliPath = resolveDaemonCliPath(import.meta.url);

    // Start the gateway process in background
    this.ensureLogsDir();
    const logStream = fs.openSync(this.logFile, "a");

    const env: Record<string, string | undefined> = { ...process.env, MCPSM_DAEMON: "1" };

    // Get environment service to detect shell and use it to spawn the node process
    const envService = getEnvironmentService();
    const shellCommand = envService.getShellCommand();

    // Prepend the current Node's bin dir inside the command so it takes
    // effect after the login shell finishes sourcing profile scripts.
    // This ensures the daemon and child processes use the same Node version.
    const nodeBinDir = path.dirname(process.execPath);
    const child: ChildProcess = spawn(
      shellCommand,
      [
        "-l",
        "-c",
        'export PATH="$1:$PATH"; shift; exec "$@"',
        "mcpsm",
        nodeBinDir,
        process.execPath,
        cliPath,
        "daemon",
        "start",
        "--foreground",
        ...(explicitSelection || []),
      ],
      { detached: true, stdio: ["ignore", logStream, logStream], env }
    );

    child.unref();

    // The daemon records its own PID once it starts; this process only spawned it
    if (child.pid) {
      return { success: true, pid: child.pid };
    }

    return { success: false, error: "Failed to start daemon process" };
  }

  /**
   * The service manager starts the daemon asynchronously; give it a moment to
   * record its PID so callers can show it.
   */
  private async waitForDaemonPid(): Promise<Result & { pid?: number }> {
    for (let i = 0; i < DAEMON_PID_POLL_ATTEMPTS; i++) {
      await new Promise((resolve) => setTimeout(resolve, DAEMON_PID_POLL_INTERVAL_MS));
      const status = this.isDaemonRunning();
      if (status.pid) {
        return { success: true, pid: status.pid };
      }
    }
    return { success: true };
  }

  /**
   * PIDs to stop: the PID the daemon wrote is the identity, and the port scan only covers a
   * daemon that never recorded one. A PID that is alive but unverifiable is left alone.
   */
  private daemonPidsToStop(port: number): { pids: number[]; error?: string } {
    const recorded = this.readPidFile();
    if (recorded === null) {
      return { pids: this.findDaemonsByPort(port) };
    }

    if (!isProcessAlive(recorded)) {
      this.clearPidFile(recorded);
      return { pids: [] };
    }

    const command = readProcessCommand(recorded);
    if (command === null) {
      return {
        pids: [],
        error: `Cannot verify PID ${recorded} from the daemon PID file; not stopping it`,
      };
    }
    if (!commandRunsMcpsmDaemon(command)) {
      log.warn(`Leaving PID ${recorded} alone: it is not the mcpsm daemon`);
      this.clearPidFile(recorded);
      return { pids: [] };
    }

    return { pids: [recorded] };
  }

  private findDaemonsByPort(port: number): number[] {
    const daemons: number[] = [];
    for (const pid of this.findProcessesByPort(port)) {
      if (this.isDaemonPid(pid)) {
        daemons.push(pid);
      } else {
        log.warn(`Leaving PID ${pid} alone: it is not the mcpsm daemon`);
      }
    }
    return daemons;
  }

  /** Stop daemon */
  async stopDaemon(): Promise<Result> {
    const configService = getConfigService();
    const port = configService.getPort();

    // Unload the auto-start service first so it doesn't respawn what we kill below
    this.runServiceManager("stop");

    const { pids, error } = this.daemonPidsToStop(port);
    if (error) {
      return { success: false, error };
    }
    const pidsToKill = new Set(pids);

    if (pidsToKill.size === 0) {
      return { success: true };
    }

    // Kill all processes
    const killPromises = Array.from(pidsToKill).map((pid) => this.killProcess(pid));
    const results = await Promise.allSettled(killPromises);

    // Log any failures
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const pid = Array.from(pidsToKill)[i];
      if (result.status === "rejected" || !result.value) {
        log.warn(`Failed to kill process ${pid}`);
      }
    }

    for (const pid of pidsToKill) {
      this.clearPidFile(pid);
    }

    // Wait a bit more to ensure port is released
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Verify port is free - this is the most important check
    if (this.isPortInUse(port)) {
      const remainingPids = this.findProcessesByPort(port);
      return {
        success: false,
        error: `Port ${port} is still in use by process(es): ${remainingPids.join(", ")}`,
      };
    }

    // Return success if port is free, even if some kill operations had issues
    // (the port being free is what matters)
    return { success: true };
  }

  /** Ask the running daemon to refresh tool filters without reconnecting servers */
  async refreshTools(): Promise<Result> {
    const status = this.isDaemonRunning();
    if (!status.running || !status.pid) {
      return { success: false, error: "Daemon is not running" };
    }

    try {
      process.kill(status.pid, "SIGUSR1");
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("ESRCH")) {
        log.warn("Failed to send tool refresh signal: process not found");
        return { success: false, error: "Daemon process not found" };
      }
      log.warn(`Failed to send tool refresh signal: ${message}`);
      return { success: false, error: message };
    }
  }

  /** Queue daemon restarts so we don't spawn overlapping processes */
  async restartDaemonSafely(): Promise<Result & { pid?: number }> {
    const run = async (): Promise<Result & { pid?: number }> => {
      const configService = getConfigService();
      const port = configService.getPort();
      const status = this.isDaemonRunning();

      // If nothing is running and the port is free, nothing to do
      if (!status.running && !this.isPortInUse(port)) {
        return { success: true };
      }

      // Preserve an explicitly selected launch set: a plain start would fall back to the
      // saved selection and silently drop servers named on the original launch
      const health = await this.checkHealth();
      const selection = health.selection;

      const stopResult = await this.stopDaemon();
      if (!stopResult.success) {
        return { success: false, error: stopResult.error || "Failed to stop daemon" };
      }

      // Extra wait to ensure port is fully released before starting
      await new Promise((resolve) => setTimeout(resolve, 300));

      return this.startDaemon(selection);
    };

    const restartPromise = this.restartLock.then(run, run);

    // Update lock but swallow errors so future restarts aren't blocked
    this.restartLock = restartPromise.then(
      () => undefined,
      () => undefined
    );

    return restartPromise;
  }

  /** Ask the running daemon to refresh its configuration without restarting */
  async refreshDaemon(previousPort?: number): Promise<Result> {
    const status = this.isDaemonRunning(previousPort);
    if (!status.running || !status.pid) {
      return { success: false, error: "Daemon is not running" };
    }

    // Send SIGHUP signal to trigger refresh
    try {
      process.kill(status.pid, "SIGHUP");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("ESRCH")) {
        log.warn("Failed to send refresh signal: process not found");
        return { success: false, error: "Daemon process not found" };
      }
      log.warn(`Failed to send refresh signal: ${message}`);
      return { success: false, error: message };
    }

    // Wait for daemon to be healthy after refresh
    try {
      const configService = getConfigService();
      const port = configService.getPort();
      await ofetch(`http://localhost:${port}/health`, {
        timeout: REFRESH_HEALTH_CHECK_TIMEOUT_MS,
        retry: REFRESH_HEALTH_CHECK_RETRY_COUNT,
        retryDelay: REFRESH_HEALTH_CHECK_RETRY_DELAY_MS,
      });
      return { success: true };
    } catch (error) {
      // Signal was sent successfully, but health check failed
      // This is expected if daemon is slow to respond - still consider success
      const message = error instanceof Error ? error.message : String(error);
      log.debug(`Refresh signal sent but health check inconclusive: ${message}`);
      if (previousPort !== undefined) return { success: false, error: message };
      return { success: true };
    }
  }

  /** Restart the daemon if it's running */
  async restartDaemon(): Promise<Result & { pid?: number }> {
    const status = this.isDaemonRunning();
    if (!status.running) {
      return { success: false, error: "Daemon is not running" };
    }

    // Stop the daemon
    const stopResult = await this.stopDaemon();
    if (!stopResult.success) {
      return { success: false, error: `Failed to stop daemon: ${stopResult.error}` };
    }

    return {
      success: true,
      error: "Use startDaemon() to start with new configuration",
    };
  }

  /** Get logs */
  getLogs(lines = 50): string[] {
    if (!fs.existsSync(this.logFile)) {
      return [];
    }

    const content = fs.readFileSync(this.logFile, "utf8");
    const allLines = content.split("\n").filter((l) => l.trim());
    return allLines.slice(-lines);
  }

  /** Clear logs */
  clearLogs(): Result {
    if (fs.existsSync(this.logFile)) {
      fs.writeFileSync(this.logFile, "");
    }
    return { success: true };
  }

  /** Get log file path */
  getLogFilePath(): string {
    return this.logFile;
  }

  // === Startup Management ===

  /** Get LaunchAgent path for macOS */
  private getLaunchAgentPath(): string {
    return path.join(os.homedir(), "Library/LaunchAgents/com.mcpsm.gateway.plist");
  }

  /** Get systemd service path for Linux */
  private getSystemdPath(): string {
    return path.join(os.homedir(), ".config/systemd/user/mcpsm.service");
  }

  /** Generate LaunchAgent content for macOS */
  private generateLaunchAgentContent(): string {
    const nodePath = escapeXml(process.execPath);
    const cliPath = escapeXml(resolveDaemonCliPath(import.meta.url));

    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.mcpsm.gateway</string>
    <key>ProgramArguments</key>
    <array>
        <string>${nodePath}</string>
        <string>${cliPath}</string>
        <string>daemon</string>
        <string>start</string>
        <string>--foreground</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${escapeXml(this.logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(this.logFile)}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>MCPSM_DAEMON</key>
        <string>1</string>
        <key>MCP_MANAGER_CONFIG_DIR</key>
        <string>${escapeXml(this.configDir)}</string>
    </dict>
</dict>
</plist>`;
  }

  /** Generate systemd service content for Linux */
  private generateSystemdContent(): string {
    const nodePath = quoteSystemd(process.execPath);
    const cliPath = quoteSystemd(resolveDaemonCliPath(import.meta.url));
    const logFile = this.logFile.replaceAll("%", "%%");

    return `[Unit]
Description=MCP Server Manager Gateway
After=network.target

[Service]
Type=simple
ExecStart=:${nodePath} ${cliPath} daemon start --foreground
Restart=always
Environment=MCPSM_DAEMON=1
Environment=${quoteSystemd(`MCP_MANAGER_CONFIG_DIR=${this.configDir}`)}
StandardOutput=append:${logFile}
StandardError=append:${logFile}

[Install]
WantedBy=default.target`;
  }

  /**
   * With auto-start installed, launchd (KeepAlive) or systemd (Restart=always) owns the
   * gateway and respawns it when killed, so start/stop must go through it; otherwise a
   * second instance races it for the port. Returns false when there is no service or the
   * service manager call failed.
   */
  private runServiceManager(action: "start" | "stop"): boolean {
    if (!this.startupServiceRunsThisConfig()) return false;
    const run = (command: string) => execSync(command, { stdio: "ignore" });
    try {
      if (process.platform === "darwin") {
        const target = `gui/${os.userInfo().uid}`;
        if (action === "stop") {
          run(`launchctl bootout ${target}/com.mcpsm.gateway`);
        } else {
          try {
            run(`launchctl bootstrap ${target} "${this.getLaunchAgentPath()}"`);
          } catch {
            // Already loaded; kickstart below starts it if it isn't running
          }
          run(`launchctl kickstart ${target}/com.mcpsm.gateway`);
        }
      } else {
        run(`systemctl --user ${action} mcpsm`);
      }
      return true;
    } catch (error) {
      log.debug(`Service manager ${action} failed:`, error);
      return false;
    }
  }

  /**
   * The LaunchAgent/systemd unit has one fixed name, so it may belong to another config
   * dir. It writes to its config dir's log file, so that path identifies the owner.
   */
  private startupServiceRunsThisConfig(): boolean {
    const file = process.platform === "darwin" ? this.getLaunchAgentPath() : this.getSystemdPath();
    try {
      const content = fs.readFileSync(file, "utf8");
      return (
        content.includes(`<string>${escapeXml(this.logFile)}</string>`) ||
        content.includes(`<string>${this.logFile}</string>`) ||
        content.includes(`append:${this.logFile.replaceAll("%", "%%")}\n`) ||
        content.includes(`append:${this.logFile}\n`)
      );
    } catch {
      return false;
    }
  }

  /** Check if startup is enabled */
  isStartupEnabled(): boolean {
    if (process.platform === "darwin") {
      return fs.existsSync(this.getLaunchAgentPath());
    } else if (process.platform === "linux") {
      return fs.existsSync(this.getSystemdPath());
    }
    return false;
  }

  /** Enable startup */
  enableStartup(): Result {
    if (process.platform === "darwin") {
      const launchAgentPath = this.getLaunchAgentPath();
      const content = this.generateLaunchAgentContent();

      const dir = path.dirname(launchAgentPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      fs.writeFileSync(launchAgentPath, content);

      try {
        execSync(`launchctl load "${launchAgentPath}"`, { stdio: "ignore" });
      } catch (error) {
        log.debug("launchctl load failed (may already be loaded):", error);
      }

      return { success: true };
    } else if (process.platform === "linux") {
      const systemdPath = this.getSystemdPath();
      const content = this.generateSystemdContent();

      const dir = path.dirname(systemdPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      fs.writeFileSync(systemdPath, content);

      try {
        execSync("systemctl --user daemon-reload", { stdio: "ignore" });
        execSync("systemctl --user enable mcpsm", { stdio: "ignore" });
      } catch (error) {
        log.debug("systemctl enable failed:", error);
      }

      return { success: true };
    }

    return { success: false, error: "Unsupported platform" };
  }

  /** Disable startup */
  disableStartup(): Result {
    if (process.platform === "darwin") {
      const launchAgentPath = this.getLaunchAgentPath();
      if (fs.existsSync(launchAgentPath)) {
        try {
          execSync(`launchctl unload "${launchAgentPath}"`, { stdio: "ignore" });
        } catch (error) {
          log.debug("launchctl unload failed:", error);
        }
        fs.unlinkSync(launchAgentPath);
      }
      return { success: true };
    } else if (process.platform === "linux") {
      const systemdPath = this.getSystemdPath();
      if (fs.existsSync(systemdPath)) {
        try {
          execSync("systemctl --user disable mcpsm", { stdio: "ignore" });
        } catch (error) {
          log.debug("systemctl disable failed:", error);
        }
        fs.unlinkSync(systemdPath);
      }
      return { success: true };
    }

    return { success: false, error: "Unsupported platform" };
  }

  /** Get platform info */
  getPlatformInfo(): { platform: string; supported: boolean; type: string } {
    if (process.platform === "darwin") {
      return { platform: "macOS", supported: true, type: "LaunchAgent" };
    } else if (process.platform === "linux") {
      return { platform: "Linux", supported: true, type: "systemd" };
    }
    return { platform: process.platform, supported: false, type: "none" };
  }

  /** Get full status with health check */
  async getStatus(): Promise<{
    running: boolean;
    pid?: number;
    startupEnabled: boolean;
    port: number;
    logFile: string;
    healthy: boolean;
    health?: DaemonHealthResponse;
  }> {
    const configService = getConfigService();
    const daemonStatus = this.isDaemonRunning();
    const port = configService.getPort();

    // If process isn't running, skip health check
    if (!daemonStatus.running) {
      return {
        running: false,
        startupEnabled: this.isStartupEnabled(),
        port,
        logFile: this.logFile,
        healthy: false,
      };
    }

    // Process is running, verify with health check
    const health = await this.checkHealth();
    const healthy = health.status === "ok";

    return {
      running: daemonStatus.running,
      pid: daemonStatus.pid,
      startupEnabled: this.isStartupEnabled(),
      port,
      logFile: this.logFile,
      healthy,
      health,
    };
  }
}

/** Singleton instance */
let instance: DaemonService | null = null;

/** Get or create the daemon service instance */
export function getDaemonService(): DaemonService {
  if (!instance) {
    instance = new DaemonService();
  }
  return instance;
}

/** Reset the singleton instance (for testing) */
export function resetDaemonService(): void {
  instance = null;
}
