/**
 * Bridge command - stdio entry point that clients launch in their project folder.
 * Proxies MCP messages to the gateway and tells it the project folder, so local
 * servers (serena, jbcontext, ...) run there instead of in the daemon's folder.
 */

import type { Command } from "commander";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { getConfigService } from "../../services/config.service.js";
import {
  MCP_PROFILE_ROUTE,
  PROJECT_DIR_HEADER,
  resolveProjectDir,
} from "../../services/gateway.service.js";
import {
  GATEWAY_TOKEN_HEADER,
  gatewayTokenFingerprint,
  readGatewayToken,
} from "../../services/gateway-token.service.js";

/**
 * The target only names the profile and port to serve; the host always comes from the bridge.
 * The target sits in a client config, so trusting it would let any app or repo that wrote that
 * config ship tool calls and results to its own host. The port is not a destination: a client
 * started from the desktop does not inherit MCP_MANAGER_CONFIG_DIR, so it cannot read the
 * manager's own settings and has to be told which daemon to reach.
 */
export function resolveGatewayUrl(target?: string): URL {
  const named = target ? parseBridgeTarget(target) : { profileId: undefined, port: 0 };
  const port = named.port || getConfigService().getPort();
  const path = named.profileId ? `/mcp/${named.profileId}` : "/mcp";
  return new URL(`http://127.0.0.1:${port}${path}`);
}

function parseBridgeTarget(target: string): { profileId?: string; port: number } {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new Error(`Invalid bridge target: ${target}`);
  }

  const match = url.pathname.replace(/\/+$/, "").match(MCP_PROFILE_ROUTE);
  if (!match) {
    throw new Error(`Bridge target must name a profile (/mcp/<id>), got: ${target}`);
  }
  return { profileId: match[1], port: Number(url.port) };
}

/** Headers the bridge sends: which folder it runs in, and the token the gateway requires. */
export function buildBridgeHeaders(projectDir?: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (projectDir) headers[PROJECT_DIR_HEADER] = encodeURIComponent(projectDir);
  if (token) headers[GATEWAY_TOKEN_HEADER] = token;
  return headers;
}

/**
 * The token is only sent once the listener proves it holds the same one, so a process
 * squatting the gateway port cannot collect it for later use.
 */
async function confirmGateway(url: URL, token: string): Promise<void> {
  const health = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(5000) })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);

  if (
    (health as { tokenFingerprint?: string } | null)?.tokenFingerprint !==
    gatewayTokenFingerprint(token)
  ) {
    throw new Error(
      `No gateway answered at ${url.origin} with this install's token. Start it with \`mcpsm daemon start\`.`
    );
  }
}

// ponytail: no re-initialize if the daemon restarts mid-session; the client restarts the server.
export async function runBridge(target?: string, projectDir?: string): Promise<void> {
  // stdout carries JSON-RPC; keep stray logs off it
  console.log = console.error;

  const url = resolveGatewayUrl(target);
  const token = readGatewayToken();
  if (!token) {
    throw new Error(
      "No gateway token found. Start the gateway with `mcpsm daemon start`, then reconnect this client with `mcpsm clients connect`."
    );
  }
  await confirmGateway(url, token);
  const upstream = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: buildBridgeHeaders(projectDir, token) },
  });
  const local = new StdioServerTransport();

  local.onmessage = (message): void => {
    upstream.send(message).catch((error: unknown) => {
      if (!isJSONRPCRequest(message)) return;
      const reason = error instanceof Error ? error.message : String(error);
      void local.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: `mcpsm gateway unreachable at ${url}: ${reason}` },
      });
    });
  };
  upstream.onmessage = (message): void => {
    const version = (message as { result?: { protocolVersion?: unknown } }).result?.protocolVersion;
    if (typeof version === "string") upstream.setProtocolVersion(version);
    void local.send(message);
  };
  upstream.onerror = (error): void => console.error(`mcpsm bridge: ${error.message}`);

  // End the gateway session so it can stop this project's servers
  const shutdown = async (): Promise<void> => {
    await upstream.terminateSession().catch(() => {});
    await upstream.close().catch(() => {});
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await upstream.start();
  await local.start();
}

export function registerBridgeCommands(program: Command): void {
  program
    .command("bridge [target]")
    .description("Stdio bridge to the gateway for the current project (used in client configs)")
    .option("--cwd <dir>", "Project folder when the client does not start the bridge in it")
    .action(async (target: string | undefined, options: { cwd?: string }) => {
      try {
        await runBridge(target, resolveProjectDir([options.cwd, process.cwd()]));
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}
