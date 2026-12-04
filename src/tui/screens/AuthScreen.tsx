/**
 * AuthScreen - OAuth authentication management for MCP servers (ink component)
 */

import React, { useState, useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Box, Text, useInput } from "ink";
import Spinner from "ink-spinner";
import open from "open";
import { ScreenLayout, ScrollableList, ConfirmDialog } from "../components/index.js";
import { createMenuSections } from "../utils/menu.js";
import { getConfigService } from "../../services/config.service.js";
import { getAuthService } from "../../services/auth.service.js";
import { getTestingService } from "../../services/testing.service.js";
import { getDaemonService } from "../../services/daemon.service.js";
import type { RemoteServer, AuthStatus } from "../../types/index.js";
import { useTheme } from "../theme/index.js";

interface AuthScreenProps {
  onBack: () => void;
  /** Optional: specific server to authenticate */
  serverId?: string;
  /** Optional: callback when authentication completes */
  onAuthComplete?: (serverId: string, success: boolean) => void;
}

type AuthPhase = "idle" | "authenticating" | "waiting" | "error";

type AuthSnapshot = {
  serverId: string;
  status: Omit<AuthStatus, "tokenPreview">;
  hasRefresh: boolean;
  isBearerOnly: boolean;
};

type AuthProgress = { phase: AuthPhase; error?: string; authUrl?: string };

const AUTH_STATUS_KEY = ["auth-screen-status"];

interface ServerAuthState {
  server: RemoteServer;
  status: AuthStatus;
  phase: AuthPhase;
  error?: string;
  authUrl?: string;
  hasRefresh?: boolean;
  isBearerOnly?: boolean;
}

export function AuthScreen({
  onBack,
  serverId: _serverId,
  onAuthComplete,
}: AuthScreenProps): React.ReactElement {
  const { theme } = useTheme();
  const queryClient = useQueryClient();
  const configService = getConfigService();
  const authService = getAuthService();
  const [progress, setProgress] = useState<Record<string, AuthProgress>>({});
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [currentAuthServer, setCurrentAuthServer] = useState<string | null>(null);
  const [message, setMessage] = useState<string>("");
  const [confirmRevoke, setConfirmRevoke] = useState<{ id: string; name: string } | null>(null);
  const refreshDaemonIfRunning = useCallback((context: string) => {
    const daemonService = getDaemonService();
    if (daemonService.isDaemonRunning().running) {
      daemonService.refreshDaemon().catch((error) => {
        console.error(`Failed to refresh daemon after ${context}:`, error);
      });
    }
  }, []);

  const { data: snapshots = [], isLoading, isError } = useQuery({
    queryKey: AUTH_STATUS_KEY,
    queryFn: async () => {
      const testingService = getTestingService();
      const refreshPromises = configService
        .getRemoteServers()
        .filter((server) => authService.isTokenExpired(server) && authService.isRefreshable(server))
        .map((server) => authService.ensureValidToken(server));
      await Promise.allSettled(refreshPromises);

      const states: AuthSnapshot[] = [];
      for (const server of configService.getRemoteServers()) {
        const token = authService.getTokenForServer(server);
        const hasToken = !!token;
        const isOAuth = !!server.oauth?.enabled;
        const hasStoredToken = !!authService.getStoredToken(server.id);
        let requiresAuth = false;
        if (!hasToken && isOAuth) {
          const testResult = await testingService.testRemoteServer(server, true);
          requiresAuth = testResult.requiresAuth || false;
        }
        if (!isOAuth && !hasToken && !hasStoredToken) continue;

        const isExpired = authService.isTokenExpired(server);
        states.push({
          serverId: server.id,
          status: {
            serverId: server.id,
            serverName: server.name,
            hasToken,
            isOAuth: isOAuth || hasToken,
            isExpired,
            expiresAt: token?.expiresAt,
            requiresAuth: (!hasToken && isOAuth) || isExpired || requiresAuth,
          },
          hasRefresh: !!token?.refreshToken || !!server.oauth?.clientSecret,
          isBearerOnly: !isOAuth,
        });
      }
      return states;
    },
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
  });

  const remoteServers = snapshots.length ? configService.getRemoteServers() : [];
  const allServers: ServerAuthState[] = snapshots.flatMap((snapshot) => {
    const server = remoteServers.find((item) => item.id === snapshot.serverId);
    if (!server) return [];
    return [
      {
        ...snapshot,
        server,
        status: {
          ...snapshot.status,
          tokenPreview: snapshot.status.hasToken
            ? authService.getTokenPreview(server) || undefined
            : undefined,
        },
        ...progress[server.id],
        phase: progress[server.id]?.phase ?? "idle",
      },
    ];
  });

  const setServerProgress = useCallback((serverId: string, value: AuthProgress) => {
    setProgress((previous) => ({ ...previous, [serverId]: value }));
  }, []);

  const updateStatus = useCallback(
    (serverId: string, patch: Partial<AuthSnapshot["status"]>) => {
      queryClient.setQueryData<AuthSnapshot[]>(AUTH_STATUS_KEY, (previous) =>
        previous?.map((entry) =>
          entry.serverId === serverId ? { ...entry, status: { ...entry.status, ...patch } } : entry
        )
      );
    },
    [queryClient]
  );

  const loadServers = useCallback(
    () => queryClient.invalidateQueries({ queryKey: AUTH_STATUS_KEY }),
    [queryClient]
  );

  // Start authentication for a server
  const startAuth = useCallback(
    async (server: RemoteServer) => {
      const configService = getConfigService();
      const authService = getAuthService();
      const testingService = getTestingService();

      void queryClient.cancelQueries({ queryKey: AUTH_STATUS_KEY });
      setCurrentAuthServer(server.id);
      setMessage(`Starting authentication for ${server.name}...`);
      setServerProgress(server.id, { phase: "authenticating" });

      // Auto-enable OAuth if not enabled
      if (!server.oauth?.enabled) {
        configService.updateRemoteServer(server.id, { oauth: { enabled: true } });
        server.oauth = { enabled: true };
      }

      // First, test to get auth requirements
      const testResult = await testingService.testRemoteServer(server, true);

      // Start OAuth flow
      const flow = await authService.startOAuthFlow(server, testResult.authRequirements);

      if (!flow) {
        setServerProgress(server.id, { phase: "error", error: "Could not start OAuth flow" });
        setCurrentAuthServer(null);
        setMessage("Could not start OAuth flow - server may not support OAuth discovery");
        return false;
      }

      setServerProgress(server.id, { phase: "waiting", authUrl: flow.authUrl });

      setMessage(`Opening browser for ${server.name}...`);

      // Open browser
      try {
        await open(flow.authUrl);
      } catch {
        setMessage(`Could not open browser. Please open the URL manually.`);
      }

      setMessage(`Waiting for authentication...`);

      // Wait for auth to complete
      const authResult = await authService.waitForAuth(flow.state);
      authService.stopCallbackServer();

      if (authResult.success) {
        // Re-test to verify and get tools
        const verification = await testingService.testRemoteServer(server);
        if (!verification.success) {
          const error = `OAuth login completed, but connection test failed: ${verification.error || "Unknown error"}`;
          setServerProgress(server.id, { phase: "error", error });
          updateStatus(server.id, { requiresAuth: verification.requiresAuth || false });
          setMessage(error);
          onAuthComplete?.(server.id, false);
          refreshDaemonIfRunning("authentication");
          setCurrentAuthServer(null);
          return false;
        }

        setServerProgress(server.id, { phase: "idle" });
        updateStatus(server.id, {
          hasToken: true,
          requiresAuth: false,
          isExpired: false,
          expiresAt: authResult.expiresAt ?? authService.getTokenForServer(server)?.expiresAt,
        });
        setMessage(`${server.name} authenticated successfully!`);
        onAuthComplete?.(server.id, true);
        refreshDaemonIfRunning("authentication");

        void loadServers();
      } else {
        setServerProgress(server.id, { phase: "error", error: authResult.error });
        setMessage(`Authentication failed: ${authResult.error}`);
        onAuthComplete?.(server.id, false);
      }

      setCurrentAuthServer(null);
      return authResult.success;
    },
    [
      onAuthComplete,
      queryClient,
      refreshDaemonIfRunning,
      loadServers,
      setServerProgress,
      updateStatus,
    ]
  );

  // Revoke authentication for a server
  const revokeAuth = useCallback(
    (serverId: string): void => {
      void queryClient.cancelQueries({ queryKey: AUTH_STATUS_KEY });
      authService.removeToken(serverId);
      refreshDaemonIfRunning("revoking auth");
      updateStatus(serverId, { hasToken: false, requiresAuth: true });
      setServerProgress(serverId, { phase: "idle" });

      setMessage(`Token revoked for ${serverId}`);
      setConfirmRevoke(null);

      // Reload to update the lists
      void loadServers();
    },
    [authService, loadServers, queryClient, refreshDaemonIfRunning, setServerProgress, updateStatus]
  );

  const loginAll = useCallback(async () => {
    const targets = allServers.filter(
      (s) => s.status.requiresAuth && !s.isBearerOnly && !s.phase?.includes("auth")
    );
    if (targets.length === 0) {
      setMessage("No servers need login");
      return;
    }

    let hasSuccessfulLogin = false;
    for (const entry of targets) {
      if (await startAuth(entry.server)) hasSuccessfulLogin = true;
    }
    if (hasSuccessfulLogin && targets.length > 1) {
      void queryClient.invalidateQueries({ queryKey: AUTH_STATUS_KEY }, { cancelRefetch: false });
    }
  }, [allServers, queryClient, startAuth]);

  // Handle keyboard input
  useInput(
    (input, key) => {
      // Skip input handling when confirmation dialog is active (ConfirmDialog handles its own input)
      if (confirmRevoke) {
        return;
      }

      // Don't process input during authentication
      if (currentAuthServer) {
        if (key.escape) {
          // Cancel authentication
          const authService = getAuthService();
          authService.stopCallbackServer();
          authService.cancelPendingAuth(currentAuthServer);
          setCurrentAuthServer(null);
          setMessage("Authentication cancelled");
          setServerProgress(currentAuthServer, { phase: "idle" });
        }
        return;
      }

      if (key.escape) {
        onBack();
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
      } else if (key.downArrow) {
        setSelectedIndex((prev) => Math.min(allServers.length - 1, prev + 1));
      } else if (key.return) {
        // Enter to authenticate server that needs auth
        const selected = allServers[selectedIndex];
        if (selected && selected.status.requiresAuth) {
          startAuth(selected.server);
        }
      } else if (input === "r" || input === "R") {
        // Revoke selected server's token (if any is stored for it)
        const selected = allServers[selectedIndex];
        if (selected && getAuthService().getStoredToken(selected.server.id)) {
          setConfirmRevoke({ id: selected.server.id, name: selected.server.name });
        }
      } else if (input.toLowerCase() === "a") {
        void loginAll();
      } else if (input === "q" || input === "Q") {
        onBack();
      }
    },
    { isActive: !isLoading }
  );

  // Create menu sections
  const authMenuSections = createMenuSections({
    actions: [
      { key: "Enter", label: "Authenticate" },
      { key: "R", label: "Revoke token" },
      { key: "A", label: "Login all" },
    ],
    showData: false,
    showConfig: false,
    showSystem: false,
  });

  if (isLoading) {
    return (
      <ScreenLayout title="OAuth Management" menuSections={authMenuSections}>
        <Box paddingX={1} paddingY={1} gap={1}>
          <Text color={theme.colors.primary}>
            <Spinner type="dots" />
          </Text>
          <Text>Checking OAuth servers...</Text>
        </Box>
      </ScreenLayout>
    );
  }

  if (isError && snapshots.length === 0) {
    return (
      <ScreenLayout title="OAuth Management" menuSections={authMenuSections}>
        <Text color={theme.colors.error}>Could not load authentication status.</Text>
      </ScreenLayout>
    );
  }

  // No OAuth servers at all
  if (allServers.length === 0) {
    return (
      <ScreenLayout
        title="OAuth Management"
        menuSections={authMenuSections}
        footer={
          <Text>
            <Text color={theme.colors.warning}>ESC</Text>
            <Text dimColor>: Back to main</Text>
          </Text>
        }
      >
        <Box paddingX={1} paddingY={1} flexDirection="column">
          <Text dimColor>No OAuth servers found.</Text>
          <Box marginTop={1}>
            <Text dimColor>
              Remote servers that require OAuth authentication will appear here.
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text dimColor>
              Add a remote server and test it - if it requires auth, it will show up.
            </Text>
          </Box>
        </Box>
      </ScreenLayout>
    );
  }

  // Footer message (hide when showing confirmation dialog)
  const footerMessage = confirmRevoke ? undefined : currentAuthServer ? (
    <Text>
      <Text color={theme.colors.warning}>ESC</Text>
      <Text dimColor>: Cancel authentication</Text>
    </Text>
  ) : message ? (
    <Text color={theme.colors.primary}>{message}</Text>
  ) : undefined;

  return (
    <ScreenLayout
      title="OAuth Management"
      menuSections={authMenuSections}
      footer={footerMessage}
    >
      {/* Revoke confirmation dialog */}
      {confirmRevoke && (
        <Box paddingX={1} marginBottom={1}>
          <ConfirmDialog
            title="Revoke Token"
            description={`Are you sure you want to revoke the OAuth token for '${confirmRevoke.name}'? You will need to re-authenticate to use this server.`}
            confirmText="Yes, revoke"
            cancelText="No, keep it"
            titleColor="red"
            onConfirm={() => {
              revokeAuth(confirmRevoke.id);
            }}
            onCancel={() => {
              setConfirmRevoke(null);
              setMessage("");
            }}
          />
        </Box>
      )}

      <Box flexDirection="column" paddingX={1}>
        {allServers.length === 0 ? (
          <Box flexDirection="column" paddingY={1}>
            <Text dimColor>No OAuth servers configured.</Text>
          </Box>
        ) : (
          <ScrollableList
            items={allServers}
            selectedIndex={selectedIndex}
            emptyMessage="No OAuth servers configured."
            renderItem={(state, index) => {
              const isSelected = index === selectedIndex;
              const { server, status, phase, error, authUrl } = state;

              let statusIcon: string;
              let statusColor: string;
              let statusText: string;

              switch (phase) {
                case "authenticating":
                case "waiting":
                  statusIcon = "○";
                  statusColor = "yellow";
                  statusText =
                    phase === "waiting" ? "waiting for browser..." : "starting...";
                  break;
                case "error":
                  statusIcon = "✗";
                  statusColor = "red";
                  statusText = error || "failed";
                  break;
              default:
                if (status.requiresAuth) {
                  statusIcon = "!";
                  statusColor = "yellow";
                  statusText = "requires authentication";
                } else if (status.hasToken) {
                  statusIcon = "✓";
                  statusColor = "green";
                  statusText = status.tokenPreview || (state.isBearerOnly ? "static token" : "authenticated");
                } else if (state.isBearerOnly) {
                  statusIcon = "○";
                  statusColor = "gray";
                  statusText = "static token";
                } else {
                  statusIcon = "○";
                  statusColor = "red";
                  statusText = "not authenticated";
                }
            }

              return (
                <Box key={server.id} flexDirection="column">
                  <Box gap={1}>
                    <Text color={isSelected ? "magenta" : "cyan"}>{isSelected ? "→" : " "}</Text>
                    <Text color={statusColor}>{statusIcon}</Text>
                    <Text bold={isSelected} color={isSelected ? "magenta" : undefined}>
                      {server.name}
                    </Text>
                    <Text color={statusColor} dimColor={!isSelected}>({statusText})</Text>
                  {phase === "waiting" && (
                    <Text color={theme.colors.primary}>
                      <Spinner type="dots" />
                    </Text>
                  )}
                </Box>
                {phase === "waiting" && authUrl && (
                  <Box marginLeft={4}>
                    <Text dimColor wrap="truncate">
                      URL: {authUrl.substring(0, 60)}...
                    </Text>
                  </Box>
                )}
                <Box marginLeft={4} gap={1}>
                  {state.isBearerOnly && <Text dimColor>Bearer token only</Text>}
                  {state.hasRefresh && <Text dimColor>Has refresh</Text>}
                </Box>
              </Box>
            );
          }}
        />
      )}
      </Box>
    </ScreenLayout>
  );
}
