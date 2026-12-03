import { execFile } from "node:child_process";
import path from "node:path";
import type { RemoteServer } from "../types/index.js";

export class CredentialCommandError extends Error {}

function isCommand(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((arg) => typeof arg === "string" && !arg.includes("\0")) &&
    path.isAbsolute(value[0]) &&
    (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value[0]))
  );
}

export function parseCredentialCommand(value: string): string[] {
  let command: unknown;
  try {
    command = JSON.parse(value);
  } catch {
    // Show the expected input without echoing the arguments.
  }
  if (!isCommand(command)) {
    throw new CredentialCommandError(
      "Enter a JSON array starting with an absolute executable path"
    );
  }
  return command;
}

export function httpsCredentialUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return url?.protocol === "https:" && !url.username && !url.password && !url.hash
    ? url
    : undefined;
}

export function usesCredentialCommand(server: RemoteServer): boolean {
  return server.bearerTokenCommand !== undefined || server.oauth?.clientSecretCommand !== undefined;
}

export function hasConflictingCredentialHeader(headers?: Record<string, string>): boolean {
  return Object.keys(headers ?? {}).some((header) =>
    ["authorization", "proxy-authorization", "host"].includes(header.trim().toLowerCase())
  );
}

export function validateCredentialCommands(server: RemoteServer): void {
  if (!usesCredentialCommand(server)) return;

  if ((server.type !== "http" && server.type !== "sse") || !httpsCredentialUrl(server.url)) {
    throw new CredentialCommandError("Credential commands require an HTTPS server URL");
  }
  if (hasConflictingCredentialHeader(server.headers)) {
    throw new CredentialCommandError(
      "Remove custom Authorization, Proxy-Authorization, and Host headers to use a credential command"
    );
  }

  if (server.bearerTokenCommand !== undefined) {
    if (!isCommand(server.bearerTokenCommand)) {
      throw new CredentialCommandError(
        "Bearer token command requires an absolute executable path and literal arguments"
      );
    }
    if (
      server.bearerToken !== undefined ||
      server.oauth?.enabled ||
      server.oauth?.clientSecretCommand !== undefined
    ) {
      throw new CredentialCommandError(
        "Choose one authentication method for the bearer token command"
      );
    }
  }

  const oauth = server.oauth;
  if (oauth?.clientSecretCommand !== undefined) {
    if (!isCommand(oauth.clientSecretCommand)) {
      throw new CredentialCommandError(
        "OAuth client secret command requires an absolute executable path and literal arguments"
      );
    }
    if (
      !oauth.enabled ||
      typeof oauth.clientId !== "string" ||
      !oauth.clientId.trim() ||
      !httpsCredentialUrl(oauth.authServerUrl) ||
      !httpsCredentialUrl(oauth.tokenEndpoint)
    ) {
      throw new CredentialCommandError(
        "OAuth client secret commands require OAuth, a client ID, an HTTPS issuer, and an HTTPS token endpoint"
      );
    }
    if (oauth.clientSecret !== undefined || server.bearerToken !== undefined) {
      throw new CredentialCommandError(
        "Choose one authentication method for the OAuth client secret command"
      );
    }
  }
}

export function runCredentialCommand(command: string[], cwd: string): Promise<string> {
  if (!isCommand(command)) {
    return Promise.reject(new CredentialCommandError("Invalid credential command"));
  }
  const [executable, ...args] = command;
  const env: Record<string, string | undefined> = {};
  for (const key of [
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "TMPDIR",
    "TEMP",
    "TMP",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }

  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024,
      },
      (error, stdout) => {
        if (error) {
          reject(
            new CredentialCommandError(
              "Credential command failed, exceeded its output limit, or timed out"
            )
          );
          return;
        }
        const secret = stdout.replace(/\r?\n$/, "");
        if (!secret.trim() || /[\p{Cc}\ufffd]/u.test(secret)) {
          reject(new CredentialCommandError("Credential command must print one nonempty line"));
          return;
        }
        resolve(secret);
      }
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

export async function resolveBearerTokenCommand(
  server: RemoteServer,
  cwd: string
): Promise<string> {
  validateCredentialCommands(server);
  if (!server.bearerTokenCommand) throw new CredentialCommandError("Missing bearer token command");
  const token = await runCredentialCommand(server.bearerTokenCommand, cwd);
  if (!/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) {
    throw new CredentialCommandError("Credential command returned an invalid bearer token");
  }
  return token;
}

export function credentialFetch(server: RemoteServer): typeof fetch {
  const origin = new URL(server.url).origin;
  return async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== origin || !httpsCredentialUrl(url.href)) {
      throw new CredentialCommandError("Credential request left the configured HTTPS origin");
    }
    return fetch(input, { ...init, redirect: "error" });
  };
}
