import { execSync } from "child_process";
import fs from "fs";
import { getConfigService } from "./config.service.js";

function commandExists(cmd: string): boolean {
  try {
    execSync(`which ${cmd}`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function getVersion(cmd: string): string | null {
  try {
    const result = execSync(`${cmd} --version`, { encoding: "utf8" });
    return result.trim().split("\n")[0];
  } catch {
    return null;
  }
}

export function runHealthChecks() {
  const nodeVersion = process.version;
  const nodeOk = parseInt(nodeVersion.slice(1)) >= 18;
  const pythonExists = commandExists("python3") || commandExists("python");
  const pythonVersion = pythonExists ? getVersion("python3") || getVersion("python") : null;
  const uvExists = commandExists("uv");
  const uvVersion = uvExists ? getVersion("uv") : null;
  const uvxExists = commandExists("uvx");
  const npmExists = commandExists("npm");
  const npmVersion = npmExists ? getVersion("npm") : null;

  const configService = getConfigService();
  const { configDir, configPath } = configService.getPaths();
  const configExists = fs.existsSync(configDir);
  const configFileExists = fs.existsSync(configPath);
  const localCount = configService.getLocalServers().length;
  const remoteCount = configService.getRemoteServers().length;

  const checks = [
    {
      name: "Node.js",
      status: nodeOk,
      info: nodeOk ? nodeVersion : `${nodeVersion} (requires >= 18.0.0)`,
    },
    { name: "Python", status: pythonExists, info: pythonVersion || "not found" },
    { name: "uv", status: uvExists, info: uvVersion || "not found (optional)" },
    { name: "uvx", status: uvxExists, info: uvxExists ? "available" : "not found (optional)" },
    { name: "npm", status: npmExists, info: npmVersion || "not found" },
    {
      name: "Config directory",
      status: configExists,
      info: configExists ? configDir : "not created",
    },
    {
      name: "Config file",
      status: configFileExists,
      info: configFileExists ? "exists" : "not found",
    },
    {
      name: "Servers configured",
      status: true,
      info: `${localCount + remoteCount} (${localCount} local, ${remoteCount} remote)`,
    },
  ];

  return {
    checks,
    allOk: checks.every(({ name, status }) => status || name === "uv" || name === "uvx"),
  };
}
