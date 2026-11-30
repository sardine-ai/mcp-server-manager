import { getConfigService } from "./config.service.js";
import { getSettingsService } from "./settings.service.js";
import { getDaemonService } from "./daemon.service.js";
import { updateConnectedGateways } from "./client-config-sync.service.js";
import { validatePort } from "../shared/validators.js";
import type { OperationResult } from "../types/index.js";

export async function changeGatewayPort(port: number) {
  const warnings: string[] = [];
  const validation = validatePort(port);
  if (!validation.valid)
    return { success: false, error: validation.error, warnings } satisfies OperationResult;

  const configService = getConfigService();
  const previousPort = configService.getPort();
  const daemonService = getDaemonService();
  const running = daemonService.isDaemonRunning(previousPort).running;
  try {
    const result = configService.setPort(port);
    if (!result.success) return { ...result, warnings };
  } catch (error) {
    configService.getConfig().port = previousPort;
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      warnings,
    };
  }
  try {
    const result = getSettingsService().set("port", port);
    if (!result.success) warnings.push(result.error || "Could not save the port in settings");
  } catch (error) {
    warnings.push(
      `Port saved, but settings could not be updated: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  warnings.push(...updateConnectedGateways());

  if (running) {
    try {
      const result = await daemonService.refreshDaemon(previousPort);
      if (!result.success)
        warnings.push(
          `Port saved, but the daemon could not refresh: ${result.error}. Restart the daemon.`
        );
    } catch (error) {
      warnings.push(
        `Port saved, but the daemon could not refresh: ${error instanceof Error ? error.message : String(error)}. Restart the daemon.`
      );
    }
  }
  return { success: true, warnings } satisfies OperationResult;
}
