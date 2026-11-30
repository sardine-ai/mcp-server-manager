/**
 * Zed Strategy - Strategy for Zed editor
 * Uses settings.json with context_servers entries
 */

import fs from "fs";
import { parseJsonWithComments } from "../../shared/json.js";
import path from "path";
import { BaseClientStrategy } from "./base-client.strategy.js";
import { tryProtectExistingPrivateFile } from "../../shared/secure-storage.js";
import type {
  ClientMetadata,
  ClientCapabilities,
  ClientPlatformPaths,
  GatewayClientAuth,
} from "../../types/client-strategy.types.js";
import type { ClientMcpConfig, ClientServerConfig } from "../../types/index.js";
import { GATEWAY_TOKEN_HEADER } from "../gateway-token.service.js";

type ZedContextServer = {
  url?: string;
  headers?: Record<string, string>;
  settings?: Record<string, unknown>;
};

type ZedConfig = ClientMcpConfig & {
  context_servers?: Record<string, ZedContextServer>;
};

function getGatewayId(profileId?: string): string {
  return profileId ? `mcpsm-${profileId}` : "mcpsm";
}

export class ZedStrategy extends BaseClientStrategy {
  readonly metadata: ClientMetadata = {
    id: "zed",
    displayName: "Zed",
    description: "Zed editor",
  };

  readonly capabilities: ClientCapabilities = {
    supportsRealTimeReload: true,
    hasSecondaryConfigPath: false,
    configFormat: "json",
    gatewayType: "url-only",
  };

  readonly paths: ClientPlatformPaths = {
    executable: "zed",
    project: ".zed/settings.json",
    primary: {
      darwin: path.join(this.getHomedir(), ".config/zed/settings.json"),
      win32: path.join(this.getAppData(), "Zed/settings.json"),
      linux: path.join(this.getHomedir(), ".config/zed/settings.json"),
    },
    appBundles: {
      darwin: "/Applications/Zed.app",
    },
  };

  // === Server Container Access (Zed uses context_servers, not standard MCP keys) ===

  protected getServersFromConfig(
    config: ClientMcpConfig
  ): Record<string, ClientServerConfig> | undefined {
    return (config as ZedConfig).context_servers;
  }

  protected setServersInConfig(
    config: ClientMcpConfig,
    _servers: Record<string, ClientServerConfig>
  ): ClientMcpConfig {
    // Zed uses context_servers, not mcpServers/servers
    // Gateway methods are fully overridden to use context_servers
    return config;
  }

  readConfig(): ClientMcpConfig | null {
    const platform = this.getPlatform();
    const configPath = this.getEffectiveConfigPath(platform);

    if (!configPath || !fs.existsSync(configPath)) {
      return null;
    }

    try {
      const data = fs.readFileSync(configPath, "utf8");
      const parsed = parseJsonWithComments(data);
      if (!parsed || typeof parsed !== "object") {
        return null;
      }
      return parsed;
    } catch (error) {
      this.log.debug(`Failed to read config from ${configPath}:`, error);
      return null;
    }
  }

  writeConfig(config: ClientMcpConfig): boolean {
    const platform = this.getPlatform();
    const configPath = this.getEffectiveConfigPath(platform);

    if (!configPath) return false;

    try {
      this.ensureDirectory(configPath);
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
      // The gateway token lives in this file, so keep it readable by its owner only
      tryProtectExistingPrivateFile(configPath);
      return true;
    } catch (error) {
      this.log.debug(`Failed to write config to ${configPath}:`, error);
      return false;
    }
  }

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

  hasGateway(config: ClientMcpConfig | null, profileId?: string): boolean {
    if (!config) return false;

    const gatewayId = getGatewayId(profileId);
    const contextServers = (config as ZedConfig).context_servers;
    const gateway = contextServers?.[gatewayId];
    if (!gateway) return false;

    return !!(
      gateway.url ||
      (gateway.headers && Object.keys(gateway.headers).length > 0) ||
      (gateway.settings && Object.keys(gateway.settings).length > 0)
    );
  }

  addGateway(
    config: ClientMcpConfig,
    port: number,
    profileId?: string,
    auth?: GatewayClientAuth
  ): ClientMcpConfig {
    const zedConfig = config as ZedConfig;
    const contextServers = zedConfig.context_servers ?? {};
    const gatewayId = getGatewayId(profileId);
    const previous = contextServers[gatewayId];
    const token = auth?.token ?? previous?.headers?.[GATEWAY_TOKEN_HEADER];
    const gatewayConfig: ZedContextServer = {
      ...previous,
      ...this.buildGatewayConfig(port, profileId),
      headers: {
        ...previous?.headers,
        ...(token ? { [GATEWAY_TOKEN_HEADER]: token } : {}),
      },
      settings: previous?.settings || {},
    };

    return {
      ...zedConfig,
      context_servers: {
        ...contextServers,
        [gatewayId]: gatewayConfig,
      },
    };
  }

  removeGateway(config: ClientMcpConfig, profileId?: string): ClientMcpConfig {
    const zedConfig = config as ZedConfig;
    const gatewayId = getGatewayId(profileId);

    if (!zedConfig.context_servers?.[gatewayId]) {
      return config;
    }

    const { [gatewayId]: _, ...rest } = zedConfig.context_servers;
    return {
      ...zedConfig,
      context_servers: rest,
    };
  }

  getServerCount(): number {
    const config = this.readConfig() as ZedConfig | null;
    if (!config) return 0;

    const contextServers = config.context_servers || {};
    let count = Object.keys(contextServers).length;

    if (config.mcpServers) count += Object.keys(config.mcpServers).length;
    if (config.servers) count += Object.keys(config.servers).length;

    return count;
  }
}
