/**
 * EditServerScreen - Lightweight editor for existing MCP servers.
 * Supports both local (stdio) and remote servers with token redaction.
 */

import React, { useState, useCallback, useMemo, useEffect } from "react";
import { Box, Text, useInput } from "ink";
import TextInput from "ink-text-input";
import { CredentialInput } from "./CredentialInput.js";
import SelectInput from "ink-select-input";
import { ScreenLayout } from "../components/index.js";
import { getConfigService } from "../../services/config.service.js";
import { getDaemonService } from "../../services/daemon.service.js";
import type { LocalServer, RemoteServer, TransportType } from "../../types/index.js";
import { REDACTED_PLACEHOLDER } from "../../shared/redaction.js";
import { formatArgsInput } from "../../shared/args.js";
import { useTheme } from "../theme/index.js";
import {
  createServerFormFields,
  prepareLocalServerUpdates,
  prepareRemoteServerUpdates,
  ServerFormFields,
  Step,
} from "./server-form.js";

interface EditServerScreenProps {
  server: LocalServer | RemoteServer;
  type: "local" | "remote";
  onBack: () => void;
  onSaved: (server: LocalServer | RemoteServer) => void;
}

const REMOTE_TYPE_OPTIONS = [
  { label: "HTTP", value: "http" },
  { label: "SSE (streaming)", value: "sse" },
];

export function EditServerScreen({
  server,
  type,
  onBack,
  onSaved,
}: EditServerScreenProps): React.ReactElement {
  const { theme } = useTheme();
  const configService = getConfigService();
  const daemonService = getDaemonService();

  const initialForm = useMemo(
    () =>
      createServerFormFields({
        name: server.name,
        serverId: server.id,
        serverType: type === "local" ? "stdio" : (server as RemoteServer).type,
        command: type === "local" ? (server as LocalServer).command : "",
        args: type === "local" ? formatArgsInput((server as LocalServer).args) : "",
        env:
          type === "local" && (server as LocalServer).env
            ? Object.entries((server as LocalServer).env!)
                .map(([k, v]) => `${k}=${v}`)
                .join(" ")
            : "",
        url: type === "remote" ? (server as RemoteServer).url : "",
        token:
          type === "remote" && (server as RemoteServer).bearerToken
            ? REDACTED_PLACEHOLDER
            : "",
        tokenCommand: type === "remote" ? (server as RemoteServer).bearerTokenCommand : undefined,
        oauthEnabled: type === "remote" ? Boolean((server as RemoteServer).oauth?.enabled) : false,
        clientId: type === "remote" ? (server as RemoteServer).oauth?.clientId || "" : "",
        clientSecret:
          type === "remote" && (server as RemoteServer).oauth?.clientSecret
            ? REDACTED_PLACEHOLDER
            : "",
        clientSecretCommand:
          type === "remote" ? (server as RemoteServer).oauth?.clientSecretCommand : undefined,
        scopes:
          type === "remote" && (server as RemoteServer).oauth?.scopes
            ? (server as RemoteServer).oauth!.scopes!.join(" ")
            : "",
        authServerUrl: type === "remote" ? (server as RemoteServer).oauth?.authServerUrl || "" : "",
        tokenEndpoint: type === "remote" ? (server as RemoteServer).oauth?.tokenEndpoint || "" : "",
      }),
    [server, type]
  );

  const [form, setForm] = useState(initialForm);
  useEffect(() => {
    setForm(initialForm);
  }, [initialForm]);
  const [step, setStep] = useState(Step.Name);
  const [error, setError] = useState<string | null>(null);

  const refreshDaemonIfRunning = useCallback(() => {
    if (daemonService.isDaemonRunning().running) {
      daemonService.refreshDaemon().catch(() => {
        // Swallow to avoid breaking the editor.
      });
    }
  }, [daemonService]);

  const updateForm = useCallback((changes: Partial<ServerFormFields>) => {
    setForm((prev) => ({ ...prev, ...changes }));
  }, []);

  const saveLocalServer = useCallback(() => {
    const prepared = prepareLocalServerUpdates(form);
    if (!prepared.success || !prepared.data) {
      setError(prepared.error || "Failed to update server");
      return;
    }

    const result = configService.updateLocalServer(server.id, prepared.data);
    if (!result.success) {
      setError(result.error || "Failed to update server");
      return;
    }

    refreshDaemonIfRunning();
    onSaved({ ...(server as LocalServer), ...prepared.data });
  }, [configService, form, onSaved, refreshDaemonIfRunning, server]);

  const saveRemoteServer = useCallback((fields = form) => {
    const prepared = prepareRemoteServerUpdates(fields, server as RemoteServer);
    if (!prepared.success || !prepared.data) {
      setError(prepared.error || "Failed to update server");
      return;
    }

    const result = configService.updateRemoteServer(server.id, prepared.data);
    if (!result.success) {
      setError(result.error || "Failed to update server");
      return;
    }

    refreshDaemonIfRunning();
    onSaved({ ...(server as RemoteServer), ...prepared.data });
  }, [configService, form, onSaved, refreshDaemonIfRunning, server]);

  useInput((_input, key) => {
    if (!key.escape) return;

    if (step === Step.Name) {
      onBack();
      return;
    }

    if (type === "local") {
      if (step === Step.Command) {
        setStep(Step.Name);
      } else if (step === Step.Args) {
        setStep(Step.Command);
      } else if (step === Step.Env) {
        setStep(Step.Args);
      }
    } else {
      if (step === Step.Type) {
        setStep(Step.Name);
      } else if (step === Step.Url) {
        setStep(Step.Type);
      } else if (step === Step.Token) {
        setStep(Step.Url);
      } else if (step === Step.OauthToggle) {
        setStep(Step.Token);
      } else if (step === Step.ClientId) {
        setStep(Step.OauthToggle);
      } else if (step === Step.ClientSecret) {
        setStep(Step.ClientId);
      } else if (step === Step.Scopes) {
        setStep(Step.ClientSecret);
      } else if (step === Step.AuthServer) {
        setStep(Step.Scopes);
      } else if (step === Step.TokenEndpoint) {
        setStep(Step.AuthServer);
      }
    }
  });

  return (
    <ScreenLayout
      title="Edit MCP Server"
      subtitle={`Editing '${server.name}' (${type === "local" ? "stdio" : (server as RemoteServer).type})`}
      shortcuts={[{ key: "ESC", label: "Back" }]}
      footer={
        type === "remote" ? (
          <Text dimColor>
            Leave '{REDACTED_PLACEHOLDER}' to keep the existing credential. Choose None to remove it.
          </Text>
        ) : undefined
      }
    >
      <Box flexDirection="column" gap={1}>
        {step === Step.Name && (
          <>
            <Text color={theme.colors.success}>Server name</Text>
            <TextInput
              value={form.name}
              onChange={(value) => updateForm({ name: value })}
              onSubmit={() => setStep(type === "local" ? Step.Command : Step.Type)}
            />
          </>
        )}

        {type === "local" && step === Step.Command && (
          <>
            <Text color={theme.colors.success}>Command</Text>
            <TextInput
              value={form.command}
              onChange={(value) => updateForm({ command: value })}
              onSubmit={() => setStep(Step.Args)}
            />
          </>
        )}

        {type === "local" && step === Step.Args && (
          <>
            <Text color={theme.colors.success}>Arguments</Text>
            <TextInput
              value={form.args}
              onChange={(value) => updateForm({ args: value })}
              onSubmit={() => setStep(Step.Env)}
            />
          </>
        )}

        {type === "local" && step === Step.Env && (
          <>
            <Text color={theme.colors.success}>Environment variables</Text>
            <Text dimColor>Format: KEY=VALUE pairs, separated by space or comma. Leave blank to clear.</Text>
            <TextInput value={form.env} onChange={(value) => updateForm({ env: value })} onSubmit={saveLocalServer} />
          </>
        )}

        {type === "remote" && step === Step.Type && (
          <>
            <Text color={theme.colors.success}>Transport</Text>
            <SelectInput
              items={REMOTE_TYPE_OPTIONS}
              initialIndex={REMOTE_TYPE_OPTIONS.findIndex(
                (opt) => opt.value === form.serverType
              )}
              onSelect={(item) => {
                updateForm({ serverType: item.value as TransportType });
                setStep(Step.Url);
              }}
            />
          </>
        )}

        {type === "remote" && step === Step.Url && (
          <>
            <Text color={theme.colors.success}>URL</Text>
            <TextInput
              value={form.url}
              onChange={(value) => updateForm({ url: value })}
              onSubmit={() => setStep(Step.Token)}
            />
          </>
        )}

        {type === "remote" && step === Step.Token && (
          <>
            <Text color={theme.colors.success}>Bearer token (optional)</Text>
            <CredentialInput
              value={form.token}
              command={form.tokenCommand}
              onSubmit={(value, command) => {
                updateForm({ token: value, tokenCommand: command });
                setStep(Step.OauthToggle);
              }}
            />
          </>
        )}

        {type === "remote" && step === Step.OauthToggle && (
          <>
            <Text color={theme.colors.success}>Enable OAuth? (y/N)</Text>
            <TextInput
              value={form.oauthEnabled ? "y" : ""}
              onChange={(value) => updateForm({ oauthEnabled: value.trim().toLowerCase().startsWith("y") })}
              onSubmit={(value) => {
                const enable = value.trim().toLowerCase().startsWith("y");
                if (enable) {
                  updateForm({ oauthEnabled: true });
                  setStep(Step.ClientId);
                  return;
                }
                saveRemoteServer({ ...form, oauthEnabled: false });
              }}
            />
          </>
        )}

        {type === "remote" && step === Step.ClientId && (
          <>
            <Text color={theme.colors.success}>OAuth Client ID (optional)</Text>
            <TextInput
              value={form.clientId}
              onChange={(value) => updateForm({ clientId: value })}
              onSubmit={() => setStep(Step.ClientSecret)}
            />
          </>
        )}

        {type === "remote" && step === Step.ClientSecret && (
          <>
            <Text color={theme.colors.success}>OAuth Client Secret (optional)</Text>
            <CredentialInput
              value={form.clientSecret}
              command={form.clientSecretCommand}
              onSubmit={(value, command) => {
                updateForm({ clientSecret: value, clientSecretCommand: command });
                setStep(Step.Scopes);
              }}
            />
          </>
        )}

        {type === "remote" && step === Step.Scopes && (
          <>
            <Text color={theme.colors.success}>OAuth Scopes (comma or space separated, optional)</Text>
            <TextInput
              value={form.scopes}
              onChange={(value) => updateForm({ scopes: value })}
              onSubmit={() => setStep(Step.AuthServer)}
            />
          </>
        )}

        {type === "remote" && step === Step.AuthServer && (
          <>
            <Text color={theme.colors.success}>
              {form.clientSecretCommand ? "OAuth issuer URL (HTTPS)" : "Auth Server URL (optional)"}
            </Text>
            <TextInput
              value={form.authServerUrl}
              onChange={(value) => updateForm({ authServerUrl: value })}
              onSubmit={(value) => {
                if (form.clientSecretCommand) setStep(Step.TokenEndpoint);
                else saveRemoteServer({ ...form, authServerUrl: value });
              }}
            />
          </>
        )}

        {type === "remote" && step === Step.TokenEndpoint && (
          <>
            <Text color={theme.colors.success}>OAuth token endpoint (HTTPS)</Text>
            <TextInput
              value={form.tokenEndpoint}
              onChange={(value) => updateForm({ tokenEndpoint: value })}
              onSubmit={(value) => saveRemoteServer({ ...form, tokenEndpoint: value })}
            />
          </>
        )}

        {error && (
          <Text color={theme.colors.error}>
            ✗ {error}
          </Text>
        )}

        <Text dimColor>ENTER to continue • ESC to go back</Text>
      </Box>
    </ScreenLayout>
  );
}
