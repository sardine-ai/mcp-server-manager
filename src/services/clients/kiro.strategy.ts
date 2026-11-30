/**
 * Kiro Strategy - Strategy for Kiro IDE
 */

import path from "path";
import { JsonClientStrategy } from "./json-client.strategy.js";
import type {
  ClientMetadata,
  ClientCapabilities,
  ClientPlatformPaths,
  GatewayClientAuth,
} from "../../types/client-strategy.types.js";
import type { ClientMcpConfig, ClientServerConfig } from "../../types/index.js";
import { tryProtectExistingPrivateFile } from "../../shared/secure-storage.js";
import { GATEWAY_TOKEN_HEADER } from "../gateway-token.service.js";

export class KiroStrategy extends JsonClientStrategy {
  readonly metadata: ClientMetadata = {
    id: "kiro",
    displayName: "Kiro",
    description: "Kiro IDE",
  };

  readonly capabilities: ClientCapabilities = {
    supportsRealTimeReload: true,
    hasSecondaryConfigPath: false,
    configFormat: "json",
    gatewayType: "url-only",
  };

  readonly paths: ClientPlatformPaths = {
    executable: "kiro",
    project: ".kiro/settings/mcp.json",
    primary: {
      darwin: path.join(this.getHomedir(), ".kiro/settings/mcp.json"),
      win32: path.join(this.getHomedir(), ".kiro/settings/mcp.json"),
      linux: path.join(this.getHomedir(), ".kiro/settings/mcp.json"),
    },
    appBundles: {
      darwin: "/Applications/Kiro.app",
    },
  };

  buildGatewayConfig(
    port: number,
    profileId?: string,
    auth?: GatewayClientAuth
  ): ClientServerConfig {
    const mcpPath = profileId ? `/mcp/${profileId}` : "/mcp";
    return {
      url: `http://localhost:${port}${mcpPath}`,
      ...(auth ? { headers: { [GATEWAY_TOKEN_HEADER]: auth.token } } : {}),
    };
  }

  /** The gateway token is stored in this file, so keep it readable by its owner only. */
  writeConfig(config: ClientMcpConfig): boolean {
    if (!super.writeConfig(config)) return false;
    const configPath = this.getEffectiveConfigPath(this.getPlatform());
    if (configPath) tryProtectExistingPrivateFile(configPath);
    return true;
  }
}
