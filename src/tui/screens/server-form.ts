import type { LocalServer, RemoteServer, Result, TransportType } from "../../types/index.js";
import { parseEnvInput, normalizeEnv } from "../../shared/env.js";
import { parseArgsInput } from "../../shared/args.js";
import { REDACTED_PLACEHOLDER } from "../../shared/redaction.js";

export enum Step {
  Name = "name",
  Type = "type",
  Command = "command",
  Args = "args",
  Env = "env",
  Url = "url",
  Token = "token",
  OauthToggle = "oauthToggle",
  ClientId = "clientId",
  ClientSecret = "clientSecret",
  Scopes = "scopes",
  AuthServer = "authServer",
  TokenEndpoint = "tokenEndpoint",
  Testing = "testing",
  Authenticating = "authenticating",
  Done = "done",
}

export const STEP_LABELS: Record<Step, string> = {
  [Step.Name]: "Server Name",
  [Step.Type]: "Server Type",
  [Step.Command]: "Command",
  [Step.Args]: "Arguments",
  [Step.Env]: "Environment",
  [Step.Url]: "Server URL",
  [Step.Token]: "Bearer Token",
  [Step.OauthToggle]: "OAuth",
  [Step.ClientId]: "OAuth Client ID",
  [Step.ClientSecret]: "OAuth Secret",
  [Step.Scopes]: "OAuth Scopes",
  [Step.AuthServer]: "Auth Server",
  [Step.TokenEndpoint]: "OAuth Token Endpoint",
  [Step.Testing]: "Testing",
  [Step.Authenticating]: "Authenticating",
  [Step.Done]: "Done",
};

export const LOCAL_STEPS: Step[] = [Step.Name, Step.Type, Step.Command, Step.Args, Step.Env];
export const REMOTE_STEPS: Step[] = [Step.Name, Step.Type, Step.Url, Step.Token, Step.OauthToggle];
export const REMOTE_OAUTH_STEPS: Step[] = [
  Step.Name,
  Step.Type,
  Step.Url,
  Step.Token,
  Step.OauthToggle,
  Step.ClientId,
  Step.ClientSecret,
  Step.Scopes,
  Step.AuthServer,
];

type ServerType = "stdio" | TransportType;

export interface ServerFormFields {
  name: string;
  serverId: string;
  serverType: ServerType | null;
  command: string;
  args: string;
  env: string;
  url: string;
  token: string;
  tokenCommand?: string[];
  oauthEnabled: boolean;
  clientId: string;
  clientSecret: string;
  clientSecretCommand?: string[];
  scopes: string;
  authServerUrl: string;
  tokenEndpoint: string;
}

const DEFAULT_SERVER_FORM_FIELDS: ServerFormFields = {
  name: "",
  serverId: "",
  serverType: null,
  command: "",
  args: "",
  env: "",
  url: "",
  token: "",
  oauthEnabled: false,
  clientId: "",
  clientSecret: "",
  scopes: "",
  authServerUrl: "",
  tokenEndpoint: "",
};

export function createServerFormFields(overrides?: Partial<ServerFormFields>): ServerFormFields {
  return { ...DEFAULT_SERVER_FORM_FIELDS, ...overrides };
}

export function getScopes(value: string): string[] {
  return value
    .split(/[ ,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function resolveBearerToken(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed === REDACTED_PLACEHOLDER) {
    return undefined;
  }
  return trimmed;
}

function buildOAuthConfig(
  fields: ServerFormFields,
  includeDisabled = false,
  existing?: RemoteServer["oauth"]
): RemoteServer["oauth"] | undefined {
  if (!fields.oauthEnabled) return includeDisabled ? { enabled: false } : undefined;

  const clientId = fields.clientId.trim();
  const clientSecret = fields.clientSecret.trim();
  const authServerUrl = fields.authServerUrl.trim();
  const scopes = getScopes(fields.scopes);
  const oauth: RemoteServer["oauth"] = { enabled: true };

  if (clientId) {
    oauth.clientId = clientId;
  }
  if (fields.clientSecretCommand) {
    oauth.clientSecretCommand = fields.clientSecretCommand;
    oauth.tokenEndpoint = fields.tokenEndpoint.trim();
  } else if (clientSecret === REDACTED_PLACEHOLDER && existing?.clientSecret) {
    oauth.clientSecret = existing.clientSecret;
  } else if (clientSecret && clientSecret !== REDACTED_PLACEHOLDER) {
    oauth.clientSecret = clientSecret;
  }
  if (scopes.length > 0) {
    oauth.scopes = scopes;
  }
  if (authServerUrl) {
    oauth.authServerUrl = authServerUrl;
  }

  return oauth;
}

export function prepareLocalServer(
  fields: ServerFormFields,
  serverId: string
): Result<LocalServer> {
  const name = fields.name.trim();
  if (!name) {
    return { success: false, error: "Name is required" };
  }

  const command = fields.command.trim();
  if (!command) {
    return { success: false, error: "Command is required" };
  }

  const envResult = parseEnvInput(fields.env.trim());
  if (!envResult.success) {
    return { success: false, error: envResult.error || "Invalid environment variables" };
  }
  const normalizedEnv = normalizeEnv(envResult.data);

  const localServer: LocalServer = {
    id: serverId,
    name,
    command,
    args: parseArgsInput(fields.args),
    ...(normalizedEnv && Object.keys(normalizedEnv).length > 0 ? { env: normalizedEnv } : {}),
  };

  return { success: true, data: localServer };
}

export function prepareLocalServerUpdates(fields: ServerFormFields): Result<Partial<LocalServer>> {
  const name = fields.name.trim();
  if (!name) {
    return { success: false, error: "Name is required" };
  }

  const command = fields.command.trim();
  if (!command) {
    return { success: false, error: "Command is required" };
  }

  const envResult = parseEnvInput(fields.env.trim());
  if (!envResult.success) {
    return { success: false, error: envResult.error || "Invalid environment variables" };
  }
  const normalizedEnv = normalizeEnv(envResult.data);

  const updates: Partial<LocalServer> = {
    name,
    command,
    args: parseArgsInput(fields.args),
  };

  updates.env = normalizedEnv && Object.keys(normalizedEnv).length > 0 ? normalizedEnv : undefined;

  return { success: true, data: updates };
}

export function prepareRemoteServer(
  fields: ServerFormFields,
  serverId: string
): Result<RemoteServer> {
  const name = fields.name.trim();
  if (!name) {
    return { success: false, error: "Name is required" };
  }

  const url = fields.url.trim();
  if (!url) {
    return { success: false, error: "URL is required" };
  }

  if (!fields.serverType || fields.serverType === "stdio") {
    return { success: false, error: "Transport type is required" };
  }

  const bearerToken = resolveBearerToken(fields.token);
  const oauth = buildOAuthConfig(fields, false);

  const remoteServer: RemoteServer = {
    id: serverId,
    name,
    url,
    type: fields.serverType,
    ...(bearerToken ? { bearerToken } : {}),
    ...(fields.tokenCommand ? { bearerTokenCommand: fields.tokenCommand } : {}),
    ...(oauth ? { oauth } : {}),
  };

  return { success: true, data: remoteServer };
}

export function prepareRemoteServerUpdates(
  fields: ServerFormFields,
  existing?: RemoteServer
): Result<Partial<RemoteServer>> {
  const name = fields.name.trim();
  if (!name) {
    return { success: false, error: "Name is required" };
  }

  const url = fields.url.trim();
  if (!url) {
    return { success: false, error: "URL is required" };
  }

  if (!fields.serverType || fields.serverType === "stdio") {
    return { success: false, error: "Transport type is required" };
  }

  const updates: Partial<RemoteServer> = {
    name,
    url,
    type: fields.serverType,
  };

  const bearerToken = resolveBearerToken(fields.token);
  if (bearerToken !== undefined) {
    updates.bearerToken = bearerToken;
  } else if (!fields.token.trim()) {
    updates.bearerToken = undefined;
  }

  if (fields.tokenCommand || existing?.bearerTokenCommand !== undefined) {
    updates.bearerTokenCommand = fields.tokenCommand;
  }
  updates.oauth = buildOAuthConfig(fields, true, existing?.oauth);

  return { success: true, data: updates };
}
