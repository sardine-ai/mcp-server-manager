/**
 * Prepares the gateway's inbound auth when a gateway process starts: it makes sure a
 * token exists, and rewrites connected clients that were set up before the token did,
 * so they do not start failing with 401 after an upgrade.
 */

import { createLogger } from "../shared/logger.js";
import {
  ensureGatewayToken,
  isGatewayTokenSynced,
  markGatewayTokenSynced,
} from "./gateway-token.service.js";
import { updateConnectedGateways } from "./client-config-sync.service.js";

const log = createLogger("GatewayAuth");

/** Creates the token if needed and returns warnings for clients still needing a reconnect. */
export function ensureGatewayAuth(): string[] {
  const { created } = ensureGatewayToken();
  if (!created && isGatewayTokenSynced()) return [];

  log.info("Writing the gateway token into connected clients");
  const warnings = updateConnectedGateways();
  if (warnings.length === 0) markGatewayTokenSynced();
  return warnings;
}
