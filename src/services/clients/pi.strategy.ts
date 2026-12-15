/**
 * Pi Strategy - Strategy for the Pi coding agent
 */

import path from "path";
import { JsonClientStrategy } from "./json-client.strategy.js";
import type {
  ClientMetadata,
  ClientCapabilities,
  ClientPlatformPaths,
} from "../../types/client-strategy.types.js";
import type { ClientServerConfig } from "../../types/index.js";

export class PiStrategy extends JsonClientStrategy {
  readonly metadata: ClientMetadata = {
    id: "pi",
    displayName: "Pi",
    description: "Pi coding agent",
  };

  readonly capabilities: ClientCapabilities = {
    supportsRealTimeReload: false,
    hasSecondaryConfigPath: false,
    configFormat: "json",
    gatewayType: "url-only",
  };

  readonly paths: ClientPlatformPaths = {
    executable: "pi",
    project: ".pi/mcp.json",
    primary: {
      darwin: path.join(this.getHomedir(), ".pi/agent/mcp.json"),
      win32: path.join(this.getHomedir(), ".pi/agent/mcp.json"),
      linux: path.join(this.getHomedir(), ".pi/agent/mcp.json"),
    },
  };

  buildGatewayConfig(port: number, profileId?: string): ClientServerConfig {
    const mcpPath = profileId ? `/mcp/${profileId}` : "/mcp";
    return {
      url: `http://localhost:${port}${mcpPath}`,
    };
  }
}
