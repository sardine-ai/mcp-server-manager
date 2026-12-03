/**
 * Version checks shared by the CLI and TUI doctor screens
 */

export interface VersionCheck {
  status: boolean;
  info: string;
}

export function evaluateDaemonVersion(
  cliVersion: string,
  daemon: { running: boolean; healthy?: boolean; version?: string }
): VersionCheck {
  if (!daemon.running) {
    return { status: true, info: "not running" };
  }

  // The daemon process is alive but its health endpoint has not answered yet; the
  // version is unknown, not old, so hold the verdict instead of asking for a restart
  if (daemon.healthy === false) {
    return { status: true, info: "not responding yet" };
  }

  if (daemon.version === cliVersion) {
    return { status: true, info: `v${daemon.version}` };
  }

  if (daemon.version === undefined) {
    return {
      status: false,
      info: `daemon is older than this CLI (v${cliVersion})`,
    };
  }

  return {
    status: false,
    info: `CLI v${cliVersion}, daemon v${daemon.version}`,
  };
}

export function evaluateCliUpdate(update: {
  latest: string;
  hasUpdate: boolean;
  installCommand: string;
}): VersionCheck {
  if (!update.hasUpdate) {
    return { status: true, info: "up to date" };
  }

  return { status: false, info: `v${update.latest} available; run ${update.installCommand}` };
}
