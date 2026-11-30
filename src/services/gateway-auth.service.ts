/**
 * Prepares the gateway's inbound auth when a gateway process starts: it makes sure a
 * token exists, and rewrites connected clients that were set up before the token did,
 * so they do not start failing with 401 after an upgrade.
 */

import path from "path";
import { createLogger } from "../shared/logger.js";
import { getConfigService } from "./config.service.js";
import {
  ensureGatewayToken,
  isGatewayTokenSynced,
  markGatewayTokenSynced,
} from "./gateway-token.service.js";
import { updateConnectedGateways } from "./client-config-sync.service.js";

const log = createLogger("GatewayAuth");

/**
 * Global client files belong to the default config dir. A daemon started from another dir
 * must leave them alone, or it would move clients away from the daemon they were set up for.
 */
function ownsGlobalClients(): boolean {
  const defaultDir = path.join(process.env.HOME || process.env.USERPROFILE || "", ".mcp-manager");
  return getConfigService().getPaths().configDir === defaultDir;
}

/** Creates the token if needed and returns warnings for clients still needing a reconnect. */
export function ensureGatewayAuth(): string[] {
  const { created } = ensureGatewayToken();
  if (!created && isGatewayTokenSynced()) return [];

  if (!ownsGlobalClients()) {
    log.debug("Leaving client configs alone: they belong to the default config dir");
    return [];
  }

  log.info("Writing the gateway token into connected clients");
  const warnings = updateConnectedGateways();
  if (warnings.length === 0) markGatewayTokenSynced();
  return warnings;
}
