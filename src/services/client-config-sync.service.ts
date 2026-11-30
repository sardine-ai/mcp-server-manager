/**
 * Rewrites the gateway entry in every client this machine has connected. Used when the
 * gateway's port or token changes, so connected clients keep working without the user
 * reconnecting each one by hand.
 */

import path from "path";
import { getConfigService } from "./config.service.js";
import { getClientStrategy, getRegisteredClientIds } from "./clients/index.js";
import { ProjectConnectionsService } from "./project-connections.service.js";
import { readGatewayToken } from "./gateway-token.service.js";
import type { ClientId, GatewayClientAuth, Platform } from "../types/index.js";

/** Token and config dir for a rewrite, or undefined when the gateway has no token yet. */
export function currentGatewayAuth(): GatewayClientAuth | undefined {
  const token = readGatewayToken();
  if (!token) return undefined;
  // Absolute, because the bridge resolves a relative dir from the client's folder
  return { token, configDir: path.resolve(getConfigService().getPaths().configDir) };
}

/**
 * Rewrite every registered gateway entry to the current port and token.
 * Returns one warning per client that could not be updated.
 */
export function updateConnectedGateways(): string[] {
  const warnings: string[] = [];
  const port = getConfigService().getPort();
  const auth = currentGatewayAuth();

  const targets: { clientId: ClientId; projectDir?: string }[] = getRegisteredClientIds().map(
    (clientId) => ({ clientId })
  );
  try {
    targets.push(...new ProjectConnectionsService().list());
  } catch (error) {
    warnings.push(
      `${error instanceof Error ? error.message : String(error)}. Project gateways could not be updated.`
    );
  }

  for (const { clientId, projectDir } of targets) {
    const strategy = getClientStrategy(clientId, projectDir);
    const configPath = strategy?.getEffectiveConfigPath(process.platform as Platform);
    if (!strategy || !configPath) continue;
    try {
      let config = strategy.readConfigForUpdate();
      if (!config) {
        if (projectDir)
          warnings.push(
            `${configPath}: config is missing. Reconnect ${clientId} in ${projectDir} when it is available.`
          );
        continue;
      }
      const keys = strategy.getGatewayKeys(config);
      if (keys.length === 0) continue;
      for (const key of keys) {
        config = strategy.addGateway(
          config,
          port,
          key === "mcpsm" ? undefined : key.slice(6),
          auth
        );
      }
      if (!strategy.writeConfig(config)) throw new Error("Failed to write config");
    } catch (error) {
      warnings.push(
        `${configPath}: ${error instanceof Error ? error.message : String(error)}. Reconnect ${clientId}${projectDir ? ` in ${projectDir}` : " globally"} to update its gateway entry.`
      );
    }
  }

  return warnings;
}
