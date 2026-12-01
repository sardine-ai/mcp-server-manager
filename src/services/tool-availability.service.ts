import { getConfigService } from "./config.service.js";
import { getDaemonService } from "./daemon.service.js";

export function setToolAvailability(filterId: string, enabled: boolean, toolNames?: string[]) {
  const configService = getConfigService();

  if (toolNames !== undefined) {
    configService.setToolsEnabled(filterId, toolNames, enabled);
  } else if (enabled) {
    configService.enableAllTools(filterId);
  } else {
    configService.disableAllTools(filterId);
  }

  return getDaemonService().refreshTools();
}
