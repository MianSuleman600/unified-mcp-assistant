import { createHash, randomBytes } from "crypto";
import { promises as fs } from "fs";
import path from "path";

const TING_MCP_URL = "https://api.meet-ting.com/mcp";
const TOKEN_STORE_PATH = path.join(process.cwd(), ".ting-oauth.json");
const ACCESS_TOKEN_TTL_MS = 55 * 60 * 1000;
const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const pendingAuthorizations = new Map();

function toBase64Url(buffer) {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

function generateCodeVerifier() {
  return toBase64Url(randomBytes(32));
}

function generateCodeChallenge(codeVerifier) {
  return toBase64Url(createHash("sha256").update(codeVerifier).digest());
}

function generateState() {
  return randomBytes(32).toString("hex");
}

function tryDecodeBase64Json(value) {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

function extractPendingStateKey(state) {
  if (!state) {
    return state;
  }

  const decodedState = tryDecodeBase64Json(state);
  if (decodedState?.state) {
    return decodedState.state;
  }

  return state;
}

async function safeJson(response) {
  const text = await response.text();

  if (!text) {
    return {};
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function discoverOAuthMetadata(serverUrl = TING_MCP_URL) {
  const mcpUrl = new URL(serverUrl);
  const protectedResourceUrl = new URL("/.well-known/oauth-protected-resource", mcpUrl);
  const protectedResourceResponse = await fetch(protectedResourceUrl, {
    headers: {
      Accept: "application/json",
    },
  });

  if (!protectedResourceResponse.ok) {
    throw new Error(
      `Failed to discover Ting protected resource metadata (${protectedResourceResponse.status}).`
    );
  }

  const protectedResource = await protectedResourceResponse.json();
  const authorizationServerUrl = protectedResource?.authorization_servers?.[0];

  if (!authorizationServerUrl) {
    throw new Error("Ting MCP discovery did not return an authorization server.");
  }

  const metadataUrl = new URL(
    "/.well-known/oauth-authorization-server",
    authorizationServerUrl
  );
  const metadataResponse = await fetch(metadataUrl, {
    headers: {
      Accept: "application/json",
    },
  });

  if (!metadataResponse.ok) {
    throw new Error(
      `Failed to discover Ting authorization server metadata (${metadataResponse.status}).`
    );
  }

  const metadata = await metadataResponse.json();

  if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
    throw new Error("Ting authorization metadata is missing required endpoints.");
  }

  return metadata;
}

function buildAuthorizationUrl({
  authorizationEndpoint,
  clientId,
  redirectUri,
  codeChallenge,
  state,
  resource,
}) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    prompt: "consent",
    resource,
  });

  return `${authorizationEndpoint}?${params.toString()}`;
}

function validateOAuthEnvironment(environment = process.env) {
  const missing = [];

  if (!environment.TING_REDIRECT_URI) {
    missing.push("TING_REDIRECT_URI");
  }

  return missing;
}

function hasOAuthConfiguration(environment = process.env) {
  return validateOAuthEnvironment(environment).length === 0;
}

function resolveConfiguredClient(environment = process.env) {
  const configuredClientId = environment.TING_CLIENT_ID?.trim();
  const configuredClientSecret = environment.TING_CLIENT_SECRET?.trim();
  const looksLikeGoogleClient = configuredClientId?.endsWith(".apps.googleusercontent.com");

  if (configuredClientId && !looksLikeGoogleClient) {
    return {
      client_id: configuredClientId,
      client_secret: configuredClientSecret || null,
    };
  }

  return null;
}

async function registerOAuthClient({ metadata, redirectUri }) {
  if (!metadata.registration_endpoint) {
    throw new Error(
      "Ting does not expose dynamic client registration for this MCP server. Provide a Ting-issued TING_CLIENT_ID or TING_MCP_ACCESS_TOKEN."
    );
  }

  const response = await fetch(metadata.registration_endpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_name: "Slack AI MCP Workspace",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });

  const data = await safeJson(response);

  if (!response.ok) {
    throw new Error(
      `Ting dynamic client registration failed (${response.status}): ${JSON.stringify(data)}`
    );
  }

  if (!data.client_id) {
    throw new Error("Ting registration succeeded but no client_id was returned.");
  }

  return {
    client_id: data.client_id,
    client_secret: data.client_secret ?? null,
    redirectUri,
  };
}

function normalizeStoredTokens(data) {
  if (!data) {
    return null;
  }

  return {
    ...data,
    client: data.client ?? null,
  };
}

async function readStoredTokens() {
  try {
    const raw = await fs.readFile(TOKEN_STORE_PATH, "utf8");
    return normalizeStoredTokens(JSON.parse(raw));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

async function writeStoredTokens(tokenData) {
  const temporaryPath = `${TOKEN_STORE_PATH}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(tokenData, null, 2)}\n`, "utf8");
  await fs.rename(temporaryPath, TOKEN_STORE_PATH);
}

async function clearStoredTokens() {
  try {
    await fs.unlink(TOKEN_STORE_PATH);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

function buildTokenSnapshot(tokenResponse, previousRefreshToken, client) {
  return {
    access_token: tokenResponse.access_token,
    refresh_token: tokenResponse.refresh_token ?? previousRefreshToken ?? null,
    token_type: tokenResponse.token_type ?? "bearer",
    expires_at: Date.now() + ACCESS_TOKEN_TTL_MS,
    workspace_id: tokenResponse.workspace_id ?? null,
    workspace_name: tokenResponse.workspace_name ?? null,
    owner: tokenResponse.owner ?? null,
    client,
  };
}

function isAccessTokenStillFresh(tokenData) {
  return Boolean(tokenData?.access_token) && Number(tokenData?.expires_at) > Date.now();
}

async function exchangeAuthorizationCode({
  tokenEndpoint,
  clientId,
  clientSecret,
  redirectUri,
  code,
  codeVerifier,
}) {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });

  if (clientSecret) {
    params.set("client_secret", clientSecret);
  }

  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });

  const data = await safeJson(response);

  if (!response.ok) {
    throw new Error(
      `Ting token exchange failed (${response.status}): ${JSON.stringify(data)}`
    );
  }

  if (!data.access_token) {
    throw new Error("Ting token exchange succeeded but no access_token was returned.");
  }

  return data;
}

async function refreshAccessToken({
  tokenEndpoint,
  clientId,
  clientSecret,
  refreshToken,
}) {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });

  if (clientSecret) {
    params.set("client_secret", clientSecret);
  }

  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });

  const data = await safeJson(response);

  if (!response.ok) {
    if (data?.error === "invalid_grant") {
      throw new Error("TING_REAUTH_REQUIRED");
    }

    throw new Error(`Ting token refresh failed (${response.status}): ${JSON.stringify(data)}`);
  }

  if (!data.access_token) {
    throw new Error("Ting token refresh succeeded but no access_token was returned.");
  }

  return data;
}

function cleanupPendingAuthorizations() {
  const now = Date.now();

  for (const [state, authState] of pendingAuthorizations.entries()) {
    if (authState.expiresAt <= now) {
      pendingAuthorizations.delete(state);
    }
  }
}

export async function beginTingAuthorization(environment = process.env) {
  const missing = validateOAuthEnvironment(environment);
  if (missing.length > 0) {
    throw new Error(
      `Ting OAuth is missing required environment variables: ${missing.join(", ")}`
    );
  }

  const metadata = await discoverOAuthMetadata();
  const state = generateState();
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);
  const redirectUri = environment.TING_REDIRECT_URI;
  const storedTokens = await readStoredTokens();
  const configuredClient = resolveConfiguredClient(environment);
  const storedClient =
    storedTokens?.client?.redirectUri === redirectUri && storedTokens?.client?.client_id
      ? storedTokens.client
      : null;
  const client =
    configuredClient ??
    storedClient ??
    (await registerOAuthClient({
      metadata,
      redirectUri,
    }));

  const authorizationUrl = buildAuthorizationUrl({
    authorizationEndpoint: metadata.authorization_endpoint,
    clientId: client.client_id,
    redirectUri,
    codeChallenge,
    state,
    resource: TING_MCP_URL,
  });

  cleanupPendingAuthorizations();
  pendingAuthorizations.set(state, {
    codeVerifier,
    redirectUri,
    tokenEndpoint: metadata.token_endpoint,
    client,
    createdAt: Date.now(),
    expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
  });

  return {
    authorizationUrl,
    state,
  };
}

export async function completeTingAuthorization({
  state,
  code,
  error,
  errorDescription,
  environment = process.env,
}) {
  cleanupPendingAuthorizations();

  if (error) {
    throw new Error(
      `Ting authorization failed: ${error}${errorDescription ? ` - ${errorDescription}` : ""}`
    );
  }

  const pendingStateKey = extractPendingStateKey(state);
  const authState = pendingAuthorizations.get(pendingStateKey);
  if (!authState) {
    throw new Error("This Ting authorization request is missing or expired. Start it again.");
  }

  if (!code) {
    throw new Error("Ting redirect did not include an authorization code.");
  }

  pendingAuthorizations.delete(pendingStateKey);

  const tokenResponse = await exchangeAuthorizationCode({
    tokenEndpoint: authState.tokenEndpoint,
    clientId: authState.client.client_id,
    clientSecret: authState.client.client_secret,
    redirectUri: authState.redirectUri,
    code,
    codeVerifier: authState.codeVerifier,
  });

  const tokenSnapshot = buildTokenSnapshot(
    tokenResponse,
    null,
    authState.client
  );
  await writeStoredTokens(tokenSnapshot);
  return tokenSnapshot;
}

export async function getTingConnectionStatus(environment = process.env) {
  const storedTokens = await readStoredTokens();
  const configured = hasOAuthConfiguration(environment) || Boolean(environment.TING_MCP_ACCESS_TOKEN);

  return {
    configured,
    connected: isAccessTokenStillFresh(storedTokens),
    hasRefreshToken: Boolean(storedTokens?.refresh_token),
    workspaceName: storedTokens?.workspace_name ?? null,
    expiresAt: storedTokens?.expires_at ?? null,
  };
}

export async function disconnectTing() {
  await clearStoredTokens();
}

export async function ensureTingAccessToken(
  environment = process.env,
  { interactive = true } = {}
) {
  if (!hasOAuthConfiguration(environment)) {
    if (environment.TING_MCP_ACCESS_TOKEN) {
      return environment.TING_MCP_ACCESS_TOKEN;
    }

    throw new Error(
      "Ting is not configured. Set TING_REDIRECT_URI, optionally provide a Ting-issued TING_CLIENT_ID/TING_CLIENT_SECRET, or provide TING_MCP_ACCESS_TOKEN."
    );
  }

  const storedTokens = await readStoredTokens();
  if (isAccessTokenStillFresh(storedTokens)) {
    return storedTokens.access_token;
  }

  const metadata = await discoverOAuthMetadata();

  if (storedTokens?.refresh_token && storedTokens?.client?.client_id) {
    try {
      const refreshedTokenResponse = await refreshAccessToken({
        tokenEndpoint: metadata.token_endpoint,
        clientId: storedTokens.client.client_id,
        clientSecret: storedTokens.client.client_secret,
        refreshToken: storedTokens.refresh_token,
      });

      const refreshedSnapshot = buildTokenSnapshot(
        refreshedTokenResponse,
        storedTokens.refresh_token,
        storedTokens.client
      );
      await writeStoredTokens(refreshedSnapshot);
      return refreshedSnapshot.access_token;
    } catch (error) {
      if (error.message !== "TING_REAUTH_REQUIRED") {
        throw error;
      }

      await clearStoredTokens();
    }
  } else if (storedTokens?.refresh_token) {
    await clearStoredTokens();
  }

  if (!interactive) {
    throw new Error(
      "Ting is not connected yet. Run the CLI auth flow first."
    );
  }

  const { authorizationUrl, state } = await beginTingAuthorization(environment);
  console.log("\nTing authorization is required.");
  console.log("Open this URL in your browser, approve access, and wait for the callback:\n");
  console.log(authorizationUrl);
  console.log("");
  console.log(`Waiting for state: ${state}`);

  throw new Error(
    "Ting needs browser authorization. Complete the OAuth flow from your configured callback URL."
  );
}

export function isTingOAuthConfigured(environment = process.env) {
  return hasOAuthConfiguration(environment) || Boolean(environment.TING_MCP_ACCESS_TOKEN);
}
