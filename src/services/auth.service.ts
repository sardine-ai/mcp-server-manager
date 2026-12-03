/**
 * OAuth Authentication service for MCP servers
 * Implements OAuth 2.1 with PKCE following the MCP specification
 */

import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "http";
import { URL, URLSearchParams } from "url";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import type {
  AuthServerMetadata,
  ProtectedResourceMetadata,
  PKCEData,
  PendingAuthorization,
  TokenResponse,
  AuthResult,
  ClientRegistration,
  ClientRegistrationRequest,
  ServerAuthRequirements,
  StoredOAuthTokens,
  RemoteServer,
  AppConfig,
} from "../types/index.js";
import { createLogger } from "../shared/logger.js";
import {
  CredentialCommandError,
  httpsCredentialUrl,
  runCredentialCommand,
  validateCredentialCommands,
} from "./credential-command.service.js";
import { renderCallbackPage } from "./auth-callback.html.js";
import {
  applyPrivateMode,
  ensurePrivateDirectory,
  PRIVATE_DIR_MODE,
  protectExistingPrivateFile,
  writePrivateFile,
  writePrivateJsonFile,
} from "../shared/secure-storage.js";

const log = createLogger("AuthService");

/** Default callback port range */
const CALLBACK_PORT_START = 8400;
const CALLBACK_PORT_END = 8450;

/** Token storage file name */
const TOKENS_FILE = "oauth-tokens.json";

/** Pending authorizations storage */
const PENDING_AUTH_FILE = "pending-auth.json";

/** Default timeout for OAuth flow (5 minutes) */
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;

/** Token refresh threshold (refresh 5 minutes before expiry) */
const TOKEN_REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

/** MCP Client information for registration */
const MCP_CLIENT_INFO = {
  client_name: "MCP Server Manager",
  software_id: "mcp-server-manager",
  software_version: "1.2.1",
};

/**
 * OAuth Authentication Service
 */
/** Proactive refresh retry config */
const PROACTIVE_REFRESH_MARGIN_MS = 10 * 60 * 1000; // 10 minutes before expiry
const PROACTIVE_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 480_000]; // exponential backoff

/** Compare server URLs, treating a trailing slash as insignificant */
function sameResourceUrl(a: string, b: string): boolean {
  const normalize = (value: string): string => {
    try {
      const url = new URL(value);
      url.pathname = url.pathname.replace(/\/+$/, "");
      return url.href;
    } catch {
      return value.trim().replace(/\/+$/, "");
    }
  };
  return normalize(a) === normalize(b);
}

export class AuthService {
  private configDir: string;
  private legacyConfigDirs: string[];
  private tokensPath: string;
  private pendingAuthPath: string;
  private tokens: Map<string, StoredOAuthTokens>;
  private pendingAuths: Map<string, PendingAuthorization>;
  private callbackServer: HttpServer | null = null;
  private callbackPort: number | null = null;

  /** Per-server refresh mutex to prevent concurrent refresh requests */
  private refreshMutexes: Map<string, Promise<StoredOAuthTokens | null>> = new Map();
  /** Proactive refresh timers keyed by server ID */
  private refreshTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  /** Retry counts for proactive refresh */
  private refreshRetryCounts: Map<string, number> = new Map();

  constructor(configDir?: string) {
    const homeDir = process.env.HOME || process.env.USERPROFILE || "";
    const defaultConfigDir = path.join(homeDir, ".mcp-manager");
    const defaultLegacyConfigDir = path.join(homeDir, ".mcpsm");
    const shouldUseDefaultPaths =
      !configDir && !process.env.MCP_MANAGER_CONFIG_DIR && !process.env.MCPSM_CONFIG_DIR;
    const shouldMigrateLegacyEnv = !configDir && !!process.env.MCP_MANAGER_CONFIG_DIR;

    this.configDir =
      configDir ||
      process.env.MCP_MANAGER_CONFIG_DIR ||
      process.env.MCPSM_CONFIG_DIR ||
      defaultConfigDir;
    this.legacyConfigDirs = Array.from(
      new Set(
        [
          shouldMigrateLegacyEnv ? process.env.MCPSM_CONFIG_DIR : undefined,
          shouldUseDefaultPaths ? defaultLegacyConfigDir : undefined,
        ].filter(Boolean) as string[]
      )
    );

    this.tokensPath = path.join(this.configDir, TOKENS_FILE);
    this.pendingAuthPath = path.join(this.configDir, PENDING_AUTH_FILE);
    this.tokens = new Map();
    this.pendingAuths = new Map();

    this.ensureConfigDir();
    this.migrateLegacyTokens();
    this.loadTokens();
    this.loadPendingAuths();
  }

  /** Ensure config directory exists */
  private ensureConfigDir(): void {
    ensurePrivateDirectory(this.configDir);
  }

  /** Move legacy OAuth tokens into the main config directory when no new file exists yet */
  private migrateLegacyTokens(): void {
    for (const legacyConfigDir of this.legacyConfigDirs) {
      if (legacyConfigDir === this.configDir) continue;

      const legacyTokensPath = path.join(legacyConfigDir, TOKENS_FILE);

      if (fs.existsSync(legacyConfigDir)) {
        applyPrivateMode(legacyConfigDir, PRIVATE_DIR_MODE);
      }

      protectExistingPrivateFile(legacyTokensPath);

      if (!fs.existsSync(this.tokensPath) && fs.existsSync(legacyTokensPath)) {
        writePrivateFile(this.tokensPath, fs.readFileSync(legacyTokensPath, "utf8"));
      }
    }
  }

  /** Load stored tokens from disk */
  private loadTokens(): void {
    try {
      if (fs.existsSync(this.tokensPath)) {
        protectExistingPrivateFile(this.tokensPath);
        const data = fs.readFileSync(this.tokensPath, "utf8");
        const parsed = JSON.parse(data) as Record<string, StoredOAuthTokens>;
        this.tokens = new Map(Object.entries(parsed));
      } else {
        this.tokens.clear();
      }
    } catch (error) {
      log.debug("Failed to load OAuth tokens:", error);
      this.tokens = new Map();
    }
  }

  private saveTokens(
    serverId: string,
    tokens: StoredOAuthTokens | null,
    expectedTokens?: StoredOAuthTokens | null
  ): boolean {
    const latestTokens = new Map<string, StoredOAuthTokens>(
      fs.existsSync(this.tokensPath)
        ? Object.entries(JSON.parse(fs.readFileSync(this.tokensPath, "utf8")))
        : []
    );
    if (
      expectedTokens !== undefined &&
      JSON.stringify(latestTokens.get(serverId) ?? null) !== JSON.stringify(expectedTokens)
    ) {
      log.warn(
        `Discarding stale OAuth refresh for ${serverId} (pid=${process.pid}); credentials changed on disk`
      );
      this.loadTokens();
      return false;
    }

    if (tokens) {
      latestTokens.set(serverId, tokens);
    } else {
      latestTokens.delete(serverId);
    }

    const tempPath = `${this.tokensPath}.${crypto.randomUUID()}.tmp`;
    try {
      writePrivateJsonFile(tempPath, Object.fromEntries(latestTokens));
      fs.renameSync(tempPath, this.tokensPath);
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
    this.tokens = latestTokens;
    log.debug(
      `OAuth credentials ${tokens ? "saved" : "removed"} for ${serverId} (pid=${process.pid}, expiresAt=${tokens?.expiresAt ?? "none"})`
    );
    return true;
  }

  /** Load pending authorizations from disk */
  private loadPendingAuths(): void {
    try {
      if (fs.existsSync(this.pendingAuthPath)) {
        protectExistingPrivateFile(this.pendingAuthPath);
        const data = fs.readFileSync(this.pendingAuthPath, "utf8");
        const parsed = JSON.parse(data) as Record<string, PendingAuthorization>;

        // Clean up expired pending auths
        const now = Date.now();
        for (const [key, auth] of Object.entries(parsed)) {
          if (now - auth.createdAt < AUTH_TIMEOUT_MS) {
            this.pendingAuths.set(key, auth);
          }
        }
      }
    } catch (error) {
      log.debug("Failed to load pending authorizations:", error);
      this.pendingAuths = new Map();
    }
  }

  /** Save pending authorizations to disk */
  private savePendingAuths(): void {
    try {
      const data = Object.fromEntries(this.pendingAuths);
      writePrivateJsonFile(this.pendingAuthPath, data);
    } catch (error) {
      log.debug("Failed to save pending authorizations:", error);
    }
  }

  // === PKCE Implementation ===

  /** Generate cryptographically secure random string */
  private generateRandomString(length: number): string {
    const bytes = crypto.randomBytes(length);
    return bytes
      .toString("base64url")
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, length);
  }

  /** Generate PKCE code verifier and challenge */
  generatePKCE(): PKCEData {
    // Generate a random code verifier (43-128 characters)
    const codeVerifier = this.generateRandomString(64);

    // Generate code challenge using SHA-256
    const hash = crypto.createHash("sha256").update(codeVerifier).digest();
    const codeChallenge = hash.toString("base64url");

    return {
      codeVerifier,
      codeChallenge,
      codeChallengeMethod: "S256",
    };
  }

  /** Generate random state parameter */
  generateState(): string {
    return this.generateRandomString(32);
  }

  // === Server Metadata Discovery ===

  /** Parse WWW-Authenticate header to extract auth requirements */
  parseWWWAuthenticate(header: string): ServerAuthRequirements {
    const result: ServerAuthRequirements = { requiresAuth: true };

    // Parse Bearer scheme parameters
    const bearerMatch = header.match(/Bearer\s+(.+)/i);
    if (!bearerMatch) {
      return result;
    }

    const params = bearerMatch[1];

    // Extract realm
    const realmMatch = params.match(/realm="([^"]+)"/);
    if (realmMatch) {
      result.realm = realmMatch[1];
    }

    // Extract resource_metadata URL (RFC 9728)
    const resourceMetadataMatch = params.match(/resource_metadata="([^"]+)"/);
    if (resourceMetadataMatch) {
      result.resourceMetadataUrl = resourceMetadataMatch[1];
    }

    // Extract scope
    const scopeMatch = params.match(/scope="([^"]+)"/);
    if (scopeMatch) {
      result.scope = scopeMatch[1];
    }

    // Extract error
    const errorMatch = params.match(/error="([^"]+)"/);
    if (errorMatch) {
      result.error = errorMatch[1];
    }

    // Extract error_description
    const errorDescMatch = params.match(/error_description="([^"]+)"/);
    if (errorDescMatch) {
      result.errorDescription = errorDescMatch[1];
    }

    return result;
  }

  /** Fetch protected resource metadata (RFC 9728) */
  async fetchProtectedResourceMetadata(
    serverUrl: string,
    metadataUrl?: string
  ): Promise<ProtectedResourceMetadata | null> {
    try {
      let url: string;

      if (metadataUrl) {
        url = metadataUrl;
      } else {
        // Try well-known URI as per RFC 9728
        const serverUri = new URL(serverUrl);
        const pathPrefix = serverUri.pathname !== "/" ? serverUri.pathname : "";
        url = `${serverUri.origin}/.well-known/oauth-protected-resource${pathPrefix}`;
      }

      log.debug("Fetching protected resource metadata from:", url);

      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
      });

      if (!response.ok) {
        log.debug("Protected resource metadata not found at:", url);
        return null;
      }

      const metadata = (await response.json()) as ProtectedResourceMetadata;
      return metadata;
    } catch (error) {
      log.debug("Error fetching protected resource metadata:", error);
      return null;
    }
  }

  /** Fetch authorization server metadata (RFC 8414) */
  async fetchAuthServerMetadata(
    authServerUrl: string,
    pinnedTokenEndpoint?: URL
  ): Promise<AuthServerMetadata | null> {
    try {
      const serverUri = new URL(authServerUrl);

      // Try OAuth 2.0 Authorization Server Metadata first (RFC 8414)
      const wellKnownUrls = [
        `${serverUri.origin}/.well-known/oauth-authorization-server${serverUri.pathname !== "/" ? serverUri.pathname : ""}`,
        `${serverUri.origin}/.well-known/oauth-authorization-server`,
        `${serverUri.origin}/.well-known/openid-configuration`,
        `${serverUri.origin}${serverUri.pathname !== "/" ? serverUri.pathname : ""}/.well-known/openid-configuration`,
      ];

      for (const url of wellKnownUrls) {
        try {
          log.debug("Trying auth server metadata at:", url);
          const response = await fetch(url, {
            method: "GET",
            headers: { Accept: "application/json" },
            ...(pinnedTokenEndpoint ? { redirect: "error" } : {}),
          });

          if (response.ok) {
            const metadata = (await response.json()) as AuthServerMetadata;
            if (metadata.authorization_endpoint && metadata.token_endpoint) {
              if (
                pinnedTokenEndpoint &&
                (httpsCredentialUrl(metadata.issuer)?.href !== serverUri.href ||
                  httpsCredentialUrl(metadata.token_endpoint)?.href !== pinnedTokenEndpoint.href ||
                  !httpsCredentialUrl(metadata.authorization_endpoint))
              ) {
                continue;
              }
              log.debug("Found auth server metadata at:", url);
              return metadata;
            }
          }
        } catch {
          continue;
        }
      }

      return null;
    } catch (error) {
      log.debug("Error fetching auth server metadata:", error);
      return null;
    }
  }

  /** Discover authorization server for a remote server */
  async discoverAuthServer(
    server: RemoteServer,
    authRequirements?: ServerAuthRequirements
  ): Promise<{
    metadata: AuthServerMetadata;
    resourceMetadata?: ProtectedResourceMetadata;
  } | null> {
    try {
      if (server.oauth?.clientSecretCommand !== undefined) {
        validateCredentialCommands(server);
        const issuer = httpsCredentialUrl(server.oauth.authServerUrl);
        const tokenEndpoint = httpsCredentialUrl(server.oauth.tokenEndpoint);
        if (!issuer || !tokenEndpoint) return null;
        const metadata = await this.fetchAuthServerMetadata(issuer.href, tokenEndpoint);
        if (!metadata) {
          log.warn(
            `OAuth discovery did not match the configured issuer and token endpoint for ${server.id}`
          );
          return null;
        }
        return { metadata };
      }

      // First, try to get protected resource metadata
      const resourceMetadata = await this.fetchProtectedResourceMetadata(
        server.url,
        authRequirements?.resourceMetadataUrl
      );

      let authServerUrl: string | undefined;

      if (resourceMetadata?.authorization_servers?.length) {
        authServerUrl = resourceMetadata.authorization_servers[0];
      } else if (server.oauth?.authServerUrl) {
        authServerUrl = server.oauth.authServerUrl;
      } else {
        // Fall back to using the server's URL as the auth server
        const serverUri = new URL(server.url);
        authServerUrl = serverUri.origin;
      }

      if (!authServerUrl) {
        log.debug("No authorization server URL found for server:", server.id);
        return null;
      }

      const metadata = await this.fetchAuthServerMetadata(authServerUrl);
      if (!metadata) {
        log.debug("Could not fetch auth server metadata for:", authServerUrl);
        return null;
      }

      return { metadata, resourceMetadata: resourceMetadata || undefined };
    } catch (error) {
      log.debug("Error discovering auth server:", error);
      return null;
    }
  }

  // === Dynamic Client Registration ===

  /** Register client dynamically with authorization server (RFC 7591) */
  async registerClient(
    registrationEndpoint: string,
    redirectUri: string
  ): Promise<ClientRegistration | null> {
    try {
      const request: ClientRegistrationRequest = {
        redirect_uris: [redirectUri],
        client_name: MCP_CLIENT_INFO.client_name,
        token_endpoint_auth_method: "none", // Public client
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        software_id: MCP_CLIENT_INFO.software_id,
        software_version: MCP_CLIENT_INFO.software_version,
      };

      const response = await fetch(registrationEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(request),
      });

      if (!response.ok) {
        const errorText = await response.text();
        log.debug("Client registration failed:", errorText);
        return null;
      }

      const registration = (await response.json()) as ClientRegistration;
      return registration;
    } catch (error) {
      log.debug("Error registering client:", error);
      return null;
    }
  }

  // === Callback Server ===

  /** Find an available port for the callback server */
  private async findAvailablePort(): Promise<number> {
    for (let port = CALLBACK_PORT_START; port <= CALLBACK_PORT_END; port++) {
      const available = await new Promise<boolean>((resolve) => {
        const server = createServer();
        server.once("error", () => resolve(false));
        server.once("listening", () => {
          server.close();
          resolve(true);
        });
        server.listen(port, "127.0.0.1");
      });

      if (available) {
        return port;
      }
    }

    throw new Error("No available port found for OAuth callback server");
  }

  /** Start the callback server to receive OAuth redirects */
  async startCallbackServer(): Promise<string> {
    if (this.callbackServer) {
      return `http://127.0.0.1:${this.callbackPort}/callback`;
    }

    this.callbackPort = await this.findAvailablePort();

    return new Promise((resolve, reject) => {
      this.callbackServer = createServer((req: IncomingMessage, res: ServerResponse) => {
        this.handleCallback(req, res);
      });

      this.callbackServer.once("error", (err) => {
        this.callbackServer = null;
        this.callbackPort = null;
        reject(err);
      });

      const port = this.callbackPort;
      if (!port) {
        reject(new Error("Callback port not set"));
        return;
      }

      this.callbackServer.listen(port, "127.0.0.1", () => {
        log.debug(`OAuth callback server listening on port ${port}`);
        resolve(`http://127.0.0.1:${port}/callback`);
      });
    });
  }

  /** Stop the callback server */
  stopCallbackServer(): void {
    if (this.callbackServer) {
      this.callbackServer.close();
      this.callbackServer = null;
      this.callbackPort = null;
      log.debug("OAuth callback server stopped");
    }
  }

  /** Handle OAuth callback */
  private handleCallback(req: IncomingMessage, res: ServerResponse): void {
    // Check if we have a valid port (use local variable for type narrowing)
    const port = this.callbackPort;
    if (!port) {
      log.warn("OAuth callback received but server port is null");
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Callback server not properly initialized");
      return;
    }

    const url = new URL(req.url || "", `http://127.0.0.1:${port}`);

    if (url.pathname !== "/callback") {
      // Silently ignore favicon and other non-callback requests
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const error = url.searchParams.get("error");
    const errorDescription = url.searchParams.get("error_description");

    if (error) {
      // Handle error response
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderCallbackPage("error", errorDescription || error));

      // Emit error event for pending auth
      if (state) {
        this.handleAuthError(state, error, errorDescription || undefined);
      }
      return;
    }

    if (!code || !state) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderCallbackPage("error", "Missing authorization code or state parameter."));
      return;
    }

    // Process the callback in the background
    this.processCallback(state, code)
      .then((result) => {
        if (result.success) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackPage("success"));
        } else {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackPage("error", result.error || "Unknown error"));
        }
      })
      .catch((err) => {
        log.debug("Callback processing error:", err);
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderCallbackPage("error", "An unexpected error occurred."));
      });
  }

  /** Handle auth error from callback */
  private handleAuthError(state: string, error: string, description?: string): void {
    const pendingAuth = this.pendingAuths.get(state);
    if (pendingAuth) {
      this.pendingAuths.delete(state);
      this.savePendingAuths();
      log.debug(`Auth error for ${pendingAuth.serverId}: ${error} - ${description}`);
    }
  }

  /** Process OAuth callback and exchange code for tokens */
  private async processCallback(state: string, code: string): Promise<AuthResult> {
    const pendingAuth = this.pendingAuths.get(state);
    if (!pendingAuth) {
      return { success: false, error: "Invalid or expired authorization state" };
    }

    try {
      const configured = this.getConfiguredRemoteServer(pendingAuth.serverId);
      const commandLogin = pendingAuth.usesClientSecretCommand;
      let clientSecret = pendingAuth.clientSecret;
      if (commandLogin) {
        if (
          !configured?.oauth?.clientSecretCommand ||
          configured.url !== pendingAuth.serverUrl ||
          configured.type !== pendingAuth.serverTransport ||
          configured.oauth.clientId !== pendingAuth.clientId ||
          configured.oauth.authServerUrl !== pendingAuth.oauthIssuer ||
          httpsCredentialUrl(configured.oauth.tokenEndpoint)?.href !== pendingAuth.tokenEndpoint
        ) {
          throw new CredentialCommandError(
            "OAuth credential configuration changed. Start a new login."
          );
        }
        validateCredentialCommands(configured);
        clientSecret = await runCredentialCommand(
          configured.oauth.clientSecretCommand,
          this.configDir
        );
        this.checkCurrentCommandClient(configured);
      } else if (configured?.oauth?.clientSecretCommand !== undefined) {
        throw new CredentialCommandError(
          "OAuth credential configuration changed. Start a new login."
        );
      }

      // Exchange authorization code for tokens
      const tokenParams = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: pendingAuth.redirectUri,
        client_id: pendingAuth.clientId,
        code_verifier: pendingAuth.pkce.codeVerifier,
      });

      if (clientSecret) {
        tokenParams.set("client_secret", clientSecret);
      }

      const response = await fetch(pendingAuth.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: tokenParams.toString(),
        ...(commandLogin ? { redirect: "error" } : {}),
      });

      if (!response.ok) {
        if (!commandLogin) log.debug("Token exchange failed:", await response.text());
        return { success: false, error: `Token exchange failed: ${response.status}` };
      }

      const tokenResponse = (await response.json()) as TokenResponse;

      // Store the tokens
      const storedTokens: StoredOAuthTokens = {
        accessToken: tokenResponse.access_token,
        tokenType: tokenResponse.token_type || "Bearer",
        refreshToken: tokenResponse.refresh_token,
        scopes: tokenResponse.scope?.split(" "),
        clientId: pendingAuth.clientId,
        ...(commandLogin
          ? { tokenEndpoint: pendingAuth.tokenEndpoint }
          : { clientSecret: pendingAuth.clientSecret }),
        resourceUrl: pendingAuth.serverUrl,
        expiresAt: tokenResponse.expires_in
          ? Date.now() + tokenResponse.expires_in * 1000
          : undefined,
      };

      if (commandLogin && configured) {
        this.checkCurrentCommandClient(configured);
      } else if (
        this.getConfiguredRemoteServer(pendingAuth.serverId)?.oauth?.clientSecretCommand !==
        undefined
      ) {
        throw new CredentialCommandError(
          "OAuth credential configuration changed. Start a new login."
        );
      }
      this.saveTokensForServer(pendingAuth.serverId, storedTokens);

      // Clean up pending auth
      this.pendingAuths.delete(state);
      this.savePendingAuths();

      log.info(
        `OAuth login saved for ${pendingAuth.serverId} (pid=${process.pid}, expiresAt=${storedTokens.expiresAt ?? "none"})`
      );

      return {
        success: true,
        token: tokenResponse.access_token,
        expiresAt: storedTokens.expiresAt,
        refreshToken: tokenResponse.refresh_token,
      };
    } catch (error) {
      if (pendingAuth.usesClientSecretCommand || error instanceof CredentialCommandError) {
        const message =
          error instanceof CredentialCommandError ? error.message : "OAuth token exchange failed";
        return { success: false, error: message };
      }
      log.debug("Error processing callback:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    } finally {
      if (pendingAuth.usesClientSecretCommand && this.pendingAuths.delete(state)) {
        this.savePendingAuths();
      }
    }
  }

  // === Authorization Flow ===

  /** Build authorization URL for a server */
  async buildAuthorizationUrl(
    server: RemoteServer,
    metadata: AuthServerMetadata,
    redirectUri: string,
    clientId: string,
    clientSecret?: string,
    scopes?: string[]
  ): Promise<{ url: string; state: string; pkce: PKCEData }> {
    const pkce = this.generatePKCE();
    const state = this.generateState();

    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: pkce.codeChallenge,
      code_challenge_method: pkce.codeChallengeMethod,
    });

    // Add scopes if specified
    if (scopes?.length) {
      params.set("scope", scopes.join(" "));
    } else if (server.oauth?.scopes?.length) {
      params.set("scope", server.oauth.scopes.join(" "));
    } else if (metadata.scopes_supported?.length) {
      params.set("scope", metadata.scopes_supported.join(" "));
    }

    // Add resource parameter (RFC 8707)
    params.set("resource", server.url);

    const url = `${metadata.authorization_endpoint}?${params.toString()}`;
    const oauth = server.oauth;
    const commandLogin = oauth?.clientSecretCommand !== undefined;

    // Store pending authorization
    const pendingAuth: PendingAuthorization = {
      serverId: server.id,
      serverUrl: server.url,
      pkce,
      state,
      redirectUri,
      authorizationEndpoint: metadata.authorization_endpoint,
      tokenEndpoint: commandLogin ? new URL(metadata.token_endpoint).href : metadata.token_endpoint,
      clientId,
      ...(commandLogin
        ? {
            usesClientSecretCommand: true,
            oauthIssuer: oauth.authServerUrl,
            serverTransport: server.type,
          }
        : { clientSecret }),
      scopes,
      createdAt: Date.now(),
    };

    this.pendingAuths.set(state, pendingAuth);
    this.savePendingAuths();

    return { url, state, pkce };
  }

  /** Start OAuth flow for a server */
  async startOAuthFlow(
    server: RemoteServer,
    authRequirements?: ServerAuthRequirements
  ): Promise<{ authUrl: string; state: string } | null> {
    try {
      // Discover authorization server
      const discovery = await this.discoverAuthServer(server, authRequirements);
      if (!discovery) {
        log.debug("Could not discover authorization server for:", server.id);
        return null;
      }

      const { metadata, resourceMetadata } = discovery;

      // Start callback server
      const redirectUri = await this.startCallbackServer();

      // Determine client ID
      let clientId = server.oauth?.clientId;
      let clientSecret = server.oauth?.clientSecret;

      // If no pre-registered client, try dynamic registration
      if (!clientId && metadata.registration_endpoint) {
        log.debug("Attempting dynamic client registration...");
        const registration = await this.registerClient(metadata.registration_endpoint, redirectUri);
        if (registration) {
          clientId = registration.client_id;
          clientSecret = registration.client_secret;
        }
      }

      // If still no client ID, use the redirect URI as client ID (Client ID Metadata Document)
      if (!clientId) {
        clientId = redirectUri;
      }

      // Determine scopes
      const scopes =
        server.oauth?.scopes ||
        (authRequirements?.scope ? [authRequirements.scope] : undefined) ||
        resourceMetadata?.scopes_supported;

      // Build authorization URL
      const { url, state } = await this.buildAuthorizationUrl(
        server,
        metadata,
        redirectUri,
        clientId,
        clientSecret,
        scopes
      );

      return { authUrl: url, state };
    } catch (error) {
      log.debug("Error starting OAuth flow:", error);
      return null;
    }
  }

  /** Wait for OAuth completion */
  async waitForAuth(state: string, timeoutMs: number = AUTH_TIMEOUT_MS): Promise<AuthResult> {
    return new Promise((resolve) => {
      const startTime = Date.now();

      // Get the pending auth to know which server we're waiting for
      const initialPendingAuth = this.pendingAuths.get(state);
      if (!initialPendingAuth) {
        resolve({ success: false, error: "No pending authorization found" });
        return;
      }

      const serverId = initialPendingAuth.serverId;
      // Track the token state before auth started
      const tokenBeforeAuth = this.getStoredToken(serverId)?.accessToken;

      const checkAuth = (): void => {
        // Check if auth is still pending
        const pendingAuth = this.pendingAuths.get(state);

        if (!pendingAuth) {
          // Auth completed (either success or failure)
          // Check if we have a NEW token for this specific server
          const currentToken = this.getStoredToken(serverId);
          if (currentToken?.accessToken && currentToken.accessToken !== tokenBeforeAuth) {
            // New token was added - success
            resolve({
              success: true,
              token: currentToken.accessToken,
              expiresAt: currentToken.expiresAt,
              refreshToken: currentToken.refreshToken,
            });
            return;
          }
          // No new token - auth was cancelled or failed
          resolve({ success: false, error: "Authorization was cancelled or failed" });
          return;
        }

        // Check timeout
        if (Date.now() - startTime > timeoutMs) {
          this.pendingAuths.delete(state);
          this.savePendingAuths();
          resolve({ success: false, error: "Authorization timeout" });
          return;
        }

        // Continue waiting
        setTimeout(checkAuth, 500);
      };

      checkAuth();
    });
  }

  // === Token Management ===

  /** Get the stored record for a server id, whatever URL it was issued for */
  getStoredToken(serverId: string): StoredOAuthTokens | null {
    this.loadTokens();
    return this.tokens.get(serverId) || null;
  }

  /**
   * Get the stored token for a server only when it was issued for that server's URL.
   * Tokens are keyed by id and ids are derived from the display name, so without this
   * check a re-added, renamed or imported server inherits the previous credentials.
   */
  getTokenForServer(server: RemoteServer): StoredOAuthTokens | null {
    const stored = this.getStoredToken(server.id);
    if (!stored) {
      return null;
    }

    if (!this.matchesCommandToken(server, stored)) return null;

    // Tokens saved before the binding existed are accepted and bound on their next save
    if (stored.resourceUrl && !sameResourceUrl(stored.resourceUrl, server.url)) {
      log.warn(
        `Ignoring OAuth credentials for ${server.id}: issued for ${stored.resourceUrl}, server is now ${server.url}`
      );
      return null;
    }

    return stored;
  }

  private matchesCommandToken(server: RemoteServer, stored: StoredOAuthTokens): boolean {
    if (server.oauth?.clientSecretCommand === undefined) return stored.tokenEndpoint === undefined;
    const endpoint = httpsCredentialUrl(server.oauth.tokenEndpoint);
    return Boolean(
      endpoint &&
      stored.tokenEndpoint === endpoint.href &&
      stored.resourceUrl === server.url &&
      stored.clientId === server.oauth.clientId
    );
  }

  private getConfiguredRemoteServer(id: string): RemoteServer | undefined {
    try {
      const config = JSON.parse(
        fs.readFileSync(path.join(this.configDir, "config.json"), "utf8")
      ) as Partial<AppConfig>;
      return config.remoteServers?.find((server) => server.id === id);
    } catch {
      return undefined;
    }
  }

  private checkCurrentCommandClient(server: RemoteServer): void {
    const current = this.getConfiguredRemoteServer(server.id);
    if (
      !current?.oauth?.enabled ||
      current.url !== server.url ||
      current.type !== server.type ||
      current.oauth.authServerUrl !== server.oauth?.authServerUrl ||
      current.oauth.tokenEndpoint !== server.oauth?.tokenEndpoint ||
      current.oauth.clientId !== server.oauth?.clientId ||
      JSON.stringify(current.oauth.clientSecretCommand) !==
        JSON.stringify(server.oauth?.clientSecretCommand)
    ) {
      throw new CredentialCommandError(
        "OAuth credential configuration changed. Start a new login."
      );
    }
    validateCredentialCommands(current);
  }

  /** Save/overwrite stored tokens for a server */
  saveTokensForServer(serverId: string, tokens: StoredOAuthTokens): void {
    this.saveTokens(serverId, tokens);
    // Note: proactive refresh rescheduling requires a RemoteServer object,
    // so it's handled by the caller or by scheduleRefreshForServer() directly.
  }

  /** Get valid access token for a server (refreshes if needed) */
  async getValidToken(server: RemoteServer): Promise<string | null> {
    const stored = this.getTokenForServer(server);
    if (!stored) {
      return null;
    }

    // Check if token is expired or about to expire
    if (stored.expiresAt && stored.expiresAt - Date.now() < TOKEN_REFRESH_THRESHOLD_MS) {
      if (stored.refreshToken) {
        // Try to refresh the token
        const refreshed = await this.refreshTokenWithMutex(server, stored);
        if (refreshed) {
          return refreshed.accessToken;
        }
      }
      // Token expired and can't refresh
      return null;
    }

    return stored.accessToken;
  }

  /** Refresh access token using refresh token */
  async refreshToken(
    server: RemoteServer,
    stored: StoredOAuthTokens
  ): Promise<StoredOAuthTokens | null> {
    if (!stored.refreshToken) {
      return null;
    }

    const tokenBeforeRefresh = this.getStoredToken(server.id);
    if (!tokenBeforeRefresh) {
      log.debug(
        `Skipping OAuth refresh for ${server.id} (pid=${process.pid}); no saved credentials`
      );
      return null;
    }

    const commandRefresh = server.oauth?.clientSecretCommand !== undefined;
    if (
      !this.matchesCommandToken(server, stored) ||
      !this.matchesCommandToken(server, tokenBeforeRefresh)
    ) {
      return null;
    }

    try {
      if (commandRefresh) this.checkCurrentCommandClient(server);
      // Discover auth server to get token endpoint
      const discovery = await this.discoverAuthServer(server);
      if (!discovery) {
        return null;
      }

      const tokenEndpoint = commandRefresh
        ? httpsCredentialUrl(server.oauth?.tokenEndpoint)?.href
        : discovery.metadata.token_endpoint;
      if (
        !tokenEndpoint ||
        (commandRefresh &&
          httpsCredentialUrl(discovery.metadata.token_endpoint)?.href !== tokenEndpoint)
      ) {
        return null;
      }
      if (commandRefresh) this.checkCurrentCommandClient(server);

      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: stored.refreshToken,
      });

      // Add client credentials if available (server config takes precedence)
      const clientId = server.oauth?.clientId || stored.clientId;
      const command = server.oauth?.clientSecretCommand;
      const clientSecret = command
        ? await runCredentialCommand(command, this.configDir)
        : server.oauth?.clientSecret || stored.clientSecret;
      if (commandRefresh) this.checkCurrentCommandClient(server);
      if (
        commandRefresh &&
        JSON.stringify(this.getStoredToken(server.id)) !== JSON.stringify(tokenBeforeRefresh)
      ) {
        return this.getTokenForServer(server);
      }

      if (clientId) {
        params.set("client_id", clientId);
        if (clientSecret) {
          params.set("client_secret", clientSecret);
        }
      }

      const response = await fetch(tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: params.toString(),
        ...(commandRefresh ? { redirect: "error" } : {}),
      });

      if (!response.ok) {
        const failure: unknown = commandRefresh ? null : await response.json().catch(() => null);
        const oauthError =
          failure &&
          typeof failure === "object" &&
          "error" in failure &&
          typeof failure.error === "string" &&
          /^[a-z_]{1,64}$/.test(failure.error)
            ? failure.error
            : "unknown";
        log.warn(
          `OAuth refresh failed for ${server.id} (pid=${process.pid}, status=${response.status}, error=${oauthError})`
        );
        return null;
      }

      const tokenResponse = (await response.json()) as TokenResponse;

      const newTokens: StoredOAuthTokens = {
        accessToken: tokenResponse.access_token,
        tokenType: tokenResponse.token_type || "Bearer",
        refreshToken: tokenResponse.refresh_token || stored.refreshToken,
        scopes: tokenResponse.scope?.split(" ") || stored.scopes,
        clientId,
        ...(commandRefresh ? { tokenEndpoint: stored.tokenEndpoint } : { clientSecret }),
        resourceUrl: stored.resourceUrl ?? server.url,
        expiresAt: tokenResponse.expires_in
          ? Date.now() + tokenResponse.expires_in * 1000
          : undefined,
      };

      if (commandRefresh) this.checkCurrentCommandClient(server);
      if (!this.saveTokens(server.id, newTokens, tokenBeforeRefresh)) {
        // The record changed underneath us, so re-check it against this server's URL
        return this.getTokenForServer(server);
      }

      return newTokens;
    } catch (error) {
      if (commandRefresh) {
        log.warn(
          error instanceof CredentialCommandError ? error.message : "OAuth token refresh failed"
        );
        return null;
      }
      log.debug("Error refreshing token:", error);
      return null;
    }
  }

  /**
   * Refresh token with per-server mutex to prevent concurrent refresh requests.
   * If a refresh is already in-flight for this server, returns the same promise.
   */
  async refreshTokenWithMutex(
    server: RemoteServer,
    stored: StoredOAuthTokens
  ): Promise<StoredOAuthTokens | null> {
    const existing = this.refreshMutexes.get(server.id);
    if (existing) {
      log.debug(`Refresh already in-flight for ${server.name}, waiting...`);
      return existing;
    }

    const refreshPromise = this.refreshToken(server, stored).finally(() => {
      this.refreshMutexes.delete(server.id);
    });

    this.refreshMutexes.set(server.id, refreshPromise);
    return refreshPromise;
  }

  /**
   * Ensure a server has a valid token, attempting refresh if expired but refreshable.
   * Returns true if the server has a valid (or freshly refreshed) token.
   */
  async ensureValidToken(server: RemoteServer): Promise<boolean> {
    const stored = this.getTokenForServer(server);
    if (!stored) {
      return false;
    }

    // Token is still valid
    if (!stored.expiresAt || stored.expiresAt > Date.now()) {
      // Also check for empty access token (invalidated by SDK)
      if (stored.accessToken && stored.accessToken.length > 0) {
        return true;
      }
    }

    // Token expired or invalidated — try refresh
    if (stored.refreshToken) {
      log.debug(`Token expired for ${server.name}, attempting refresh...`);
      const refreshed = await this.refreshTokenWithMutex(server, stored);
      return refreshed !== null;
    }

    return false;
  }

  // === Proactive Refresh Scheduling ===

  /**
   * Start proactive refresh timers for all servers with refresh tokens.
   * @param servers List of remote servers to monitor
   * @param onRefreshed Callback when a server's token is successfully refreshed
   */
  startProactiveRefresh(servers: RemoteServer[], onRefreshed?: (serverId: string) => void): void {
    this.stopProactiveRefresh();
    log.debug(`Starting proactive refresh for ${servers.length} server(s)`);

    for (const server of servers) {
      this.scheduleRefreshForServer(server, onRefreshed);
    }
  }

  /** Stop all proactive refresh timers */
  stopProactiveRefresh(): void {
    for (const [serverId, timer] of this.refreshTimers) {
      clearTimeout(timer);
      log.debug(`Stopped proactive refresh timer for ${serverId}`);
    }
    this.refreshTimers.clear();
    this.refreshRetryCounts.clear();
  }

  /**
   * Schedule a proactive refresh for a single server.
   * Called automatically when tokens are saved.
   */
  scheduleRefreshForServer(server: RemoteServer, onRefreshed?: (serverId: string) => void): void {
    // Clear existing timer for this server
    const existingTimer = this.refreshTimers.get(server.id);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    this.refreshRetryCounts.delete(server.id);

    const stored = this.getTokenForServer(server);
    if (!stored?.refreshToken || !stored.expiresAt) {
      return;
    }

    // Schedule refresh 10 minutes before expiry. Tokens living less than that
    // are refreshed halfway through, otherwise they would refresh every second.
    const remainingMs = stored.expiresAt - Date.now();
    const delay =
      remainingMs > PROACTIVE_REFRESH_MARGIN_MS
        ? remainingMs - PROACTIVE_REFRESH_MARGIN_MS
        : Math.max(remainingMs / 2, 1000);

    log.debug(`Scheduling proactive refresh for ${server.name} in ${Math.round(delay / 1000)}s`);

    const timer = setTimeout(() => {
      this.executeProactiveRefresh(server, onRefreshed);
    }, delay);

    // Don't let the timer keep the process alive
    if (timer.unref) {
      timer.unref();
    }

    this.refreshTimers.set(server.id, timer);
  }

  /** Execute a proactive refresh with exponential backoff on failure */
  private async executeProactiveRefresh(
    server: RemoteServer,
    onRefreshed?: (serverId: string) => void
  ): Promise<void> {
    const stored = this.getTokenForServer(server);
    if (!stored?.refreshToken) {
      log.debug(`No refresh token for ${server.name}, skipping proactive refresh`);
      return;
    }

    log.debug(`Proactive refresh executing for ${server.name}`);

    try {
      const refreshed = await this.refreshTokenWithMutex(server, stored);

      if (refreshed) {
        log.info(`Proactive refresh succeeded for ${server.name}`);
        this.refreshRetryCounts.delete(server.id);
        // Schedule the next refresh based on new expiry
        this.scheduleRefreshForServer(server, onRefreshed);
        onRefreshed?.(server.id);
      } else {
        this.handleProactiveRefreshFailure(server, onRefreshed);
      }
    } catch (error) {
      log.warn(`Proactive refresh error for ${server.name}:`, error);
      this.handleProactiveRefreshFailure(server, onRefreshed);
    }
  }

  /** Handle proactive refresh failure with exponential backoff */
  private handleProactiveRefreshFailure(
    server: RemoteServer,
    onRefreshed?: (serverId: string) => void
  ): void {
    const retryCount = this.refreshRetryCounts.get(server.id) || 0;

    // Keep retrying at the longest delay so a login done by another process is picked up
    const delay =
      PROACTIVE_RETRY_DELAYS_MS[Math.min(retryCount, PROACTIVE_RETRY_DELAYS_MS.length - 1)];
    log.warn(
      `Proactive refresh failed for ${server.name}, retry ${retryCount + 1} in ${delay / 1000}s`
    );

    this.refreshRetryCounts.set(server.id, retryCount + 1);

    const timer = setTimeout(() => {
      this.executeProactiveRefresh(server, onRefreshed);
    }, delay);

    if (timer.unref) {
      timer.unref();
    }

    this.refreshTimers.set(server.id, timer);
  }

  /** Check if a server has valid OAuth tokens */
  hasValidToken(server: RemoteServer): boolean {
    const stored = this.getTokenForServer(server);
    if (!stored) {
      return false;
    }

    // Check expiration
    if (stored.expiresAt && stored.expiresAt < Date.now()) {
      return false;
    }

    return true;
  }

  /** Remove token for a server */
  removeToken(serverId: string): void {
    this.saveTokens(serverId, null);
    log.info(`OAuth credentials removed for ${serverId} (pid=${process.pid})`);
  }

  /** Clear all tokens */
  clearAllTokens(): void {
    this.tokens.clear();
    writePrivateJsonFile(this.tokensPath, {});
  }

  /** Get token preview (masked) */
  getTokenPreview(server: RemoteServer): string | null {
    const stored = this.getTokenForServer(server);
    if (!stored) {
      return null;
    }

    const token = stored.accessToken;
    if (token.length <= 8) {
      return "****";
    }

    return `${token.slice(0, 4)}...${token.slice(-4)}`;
  }

  /** Check if token is expired */
  isTokenExpired(server: RemoteServer): boolean {
    const stored = this.getTokenForServer(server);
    if (!stored || !stored.expiresAt) {
      return false;
    }

    return stored.expiresAt < Date.now();
  }

  /** Check if token is expired but can be refreshed */
  isRefreshable(server: RemoteServer): boolean {
    const stored = this.getTokenForServer(server);
    if (!stored) {
      return false;
    }

    if (this.isTokenExpired(server) && stored.refreshToken) {
      return true;
    }

    return false;
  }

  // === Utility Methods ===

  /** Check if a server requires OAuth */
  serverRequiresOAuth(server: RemoteServer): boolean {
    return server.oauth?.enabled === true;
  }

  /** Get all servers with pending auth */
  getPendingAuthServers(): string[] {
    return Array.from(this.pendingAuths.values()).map((p) => p.serverId);
  }

  /** Cancel pending auth for a server */
  cancelPendingAuth(serverId: string): void {
    for (const [state, auth] of this.pendingAuths) {
      if (auth.serverId === serverId) {
        this.pendingAuths.delete(state);
      }
    }
    this.savePendingAuths();
  }

  /** Clean up expired pending authorizations */
  cleanupExpiredAuths(): void {
    const now = Date.now();
    for (const [state, auth] of this.pendingAuths) {
      if (now - auth.createdAt > AUTH_TIMEOUT_MS) {
        this.pendingAuths.delete(state);
      }
    }
    this.savePendingAuths();
  }

  /** Open URL in default browser */
  async openBrowser(url: string): Promise<boolean> {
    try {
      const { default: open } = await import("open");
      await open(url);
      return true;
    } catch {
      // Fallback to platform-specific commands
      const { exec } = await import("child_process");
      const platform = process.platform;

      let command: string;
      if (platform === "darwin") {
        command = `open "${url}"`;
      } else if (platform === "win32") {
        command = `start "" "${url}"`;
      } else {
        command = `xdg-open "${url}"`;
      }

      return new Promise((resolve) => {
        exec(command, (error) => {
          if (error) {
            log.debug("Failed to open browser:", error);
            resolve(false);
          } else {
            resolve(true);
          }
        });
      });
    }
  }

  /** Get pending authorization state for a server */
  getPendingAuthState(serverId: string): string | null {
    for (const [state, pending] of this.pendingAuths.entries()) {
      if (pending.serverId === serverId) {
        return state;
      }
    }
    return null;
  }

  /** Reload tokens and pending auths from disk (used by daemon refresh) */
  reload(): void {
    this.loadTokens();
    this.loadPendingAuths();
  }

  /** Get storage paths for watchers/diagnostics */
  getStoragePaths(): { configDir: string; tokensPath: string; pendingAuthPath: string } {
    return {
      configDir: this.configDir,
      tokensPath: this.tokensPath,
      pendingAuthPath: this.pendingAuthPath,
    };
  }
}

/** Singleton instance */
let instance: AuthService | null = null;

/** Get or create the auth service instance */
export function getAuthService(configDir?: string): AuthService {
  if (!instance) {
    instance = new AuthService(configDir);
  }
  return instance;
}

/** Reset the singleton instance (for testing) */
export function resetAuthService(): void {
  if (instance) {
    instance.stopCallbackServer();
  }
  instance = null;
}

export default AuthService;
