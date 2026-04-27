import { createHash, randomBytes } from "crypto";
import { promises as fs } from "fs";
import path from "path";

const NOTION_MCP_URL = "https://mcp.notion.com/mcp";
const TOKEN_STORE_PATH = path.join(process.cwd(), ".notion-oauth.json");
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

async function discoverOAuthMetadata(serverUrl = NOTION_MCP_URL) {
  const mcpUrl = new URL(serverUrl);
  const protectedResourceUrl = new URL("/.well-known/oauth-protected-resource", mcpUrl);
  const protectedResourceResponse = await fetch(protectedResourceUrl, {
    headers: {
      Accept: "application/json",
    },
  });

  if (!protectedResourceResponse.ok) {
    throw new Error(
      `Failed to discover Notion protected resource metadata (${protectedResourceResponse.status}).`
    );
  }

  const protectedResource = await protectedResourceResponse.json();
  const authorizationServerUrl = protectedResource?.authorization_servers?.[0];

  if (!authorizationServerUrl) {
    throw new Error("Notion MCP discovery did not return an authorization server.");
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
      `Failed to discover Notion authorization server metadata (${metadataResponse.status}).`
    );
  }

  const metadata = await metadataResponse.json();

  if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
    throw new Error("Notion authorization metadata is missing required endpoints.");
  }

  return metadata;
}

function buildAuthorizationUrl({
  authorizationEndpoint,
  clientId,
  redirectUri,
  codeChallenge,
  state,
}) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    prompt: "consent",
  });

  return `${authorizationEndpoint}?${params.toString()}`;
}

function validateOAuthEnvironment(environment = process.env) {
  const missing = [];

  if (!environment.NOTION_OAUTH_REDIRECT_URI) {
    missing.push("NOTION_OAUTH_REDIRECT_URI");
  }

  return missing;
}

function hasOAuthConfiguration(environment = process.env) {
  return validateOAuthEnvironment(environment).length === 0;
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

async function registerOAuthClient({ metadata, redirectUri }) {
  if (!metadata.registration_endpoint) {
    throw new Error("Notion did not expose a registration endpoint for MCP OAuth.");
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
      `Notion dynamic client registration failed (${response.status}): ${JSON.stringify(data)}`
    );
  }

  if (!data.client_id) {
    throw new Error("Notion registration succeeded but no client_id was returned.");
  }

  return {
    client_id: data.client_id,
    client_secret: data.client_secret ?? null,
    redirectUri,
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

function buildTokenSnapshot(tokenResponse, previousRefreshToken) {
  return {
    access_token: tokenResponse.access_token,
    refresh_token: tokenResponse.refresh_token ?? previousRefreshToken ?? null,
    token_type: tokenResponse.token_type ?? "bearer",
    expires_at: Date.now() + ACCESS_TOKEN_TTL_MS,
    workspace_id: tokenResponse.workspace_id ?? null,
    workspace_name: tokenResponse.workspace_name ?? null,
    owner: tokenResponse.owner ?? null,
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
      `Notion token exchange failed (${response.status}): ${JSON.stringify(data)}`
    );
  }

  if (!data.access_token) {
    throw new Error("Notion token exchange succeeded but no access_token was returned.");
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
      throw new Error("NOTION_REAUTH_REQUIRED");
    }

    throw new Error(`Notion token refresh failed (${response.status}): ${JSON.stringify(data)}`);
  }

  if (!data.access_token) {
    throw new Error("Notion token refresh succeeded but no access_token was returned.");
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

export async function beginNotionAuthorization(environment = process.env) {
  const missing = validateOAuthEnvironment(environment);
  if (missing.length > 0) {
    throw new Error(
      `Notion OAuth is missing required environment variables: ${missing.join(", ")}`
    );
  }

  const metadata = await discoverOAuthMetadata();
  const storedTokens = await readStoredTokens();
  const redirectUri = environment.NOTION_OAUTH_REDIRECT_URI;
  const registeredClient =
    storedTokens?.client?.redirectUri === redirectUri && storedTokens?.client?.client_id
      ? storedTokens.client
      : await registerOAuthClient({ metadata, redirectUri });
  const state = generateState();
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);

  const authorizationUrl = buildAuthorizationUrl({
    authorizationEndpoint: metadata.authorization_endpoint,
    clientId: registeredClient.client_id,
    redirectUri,
    codeChallenge,
    state,
  });

  cleanupPendingAuthorizations();
  pendingAuthorizations.set(state, {
    codeVerifier,
    redirectUri,
    tokenEndpoint: metadata.token_endpoint,
    client: registeredClient,
    createdAt: Date.now(),
    expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
  });

  return {
    authorizationUrl,
    state,
  };
}

export async function completeNotionAuthorization({
  state,
  code,
  error,
  errorDescription,
  environment = process.env,
}) {
  cleanupPendingAuthorizations();

  if (error) {
    throw new Error(
      `Notion authorization failed: ${error}${errorDescription ? ` - ${errorDescription}` : ""}`
    );
  }

  const pendingStateKey = extractPendingStateKey(state);
  const authState = pendingAuthorizations.get(pendingStateKey);
  if (!authState) {
    throw new Error("This Notion authorization request is missing or expired. Start it again.");
  }

  if (!code) {
    throw new Error("Notion redirect did not include an authorization code.");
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

  const tokenSnapshot = {
    ...buildTokenSnapshot(tokenResponse),
    client: authState.client,
  };
  await writeStoredTokens(tokenSnapshot);
  return tokenSnapshot;
}

export async function getNotionConnectionStatus(environment = process.env) {
  const storedTokens = await readStoredTokens();
  const configured = hasOAuthConfiguration(environment) || Boolean(environment.NOTION_MCP_ACCESS_TOKEN);

  return {
    configured,
    connected: isAccessTokenStillFresh(storedTokens),
    hasRefreshToken: Boolean(storedTokens?.refresh_token),
    workspaceName: storedTokens?.workspace_name ?? null,
    expiresAt: storedTokens?.expires_at ?? null,
  };
}

export async function disconnectNotion() {
  await clearStoredTokens();
}

export async function ensureNotionAccessToken(
  environment = process.env,
  { interactive = true } = {}
) {
  if (!hasOAuthConfiguration(environment)) {
    if (environment.NOTION_MCP_ACCESS_TOKEN) {
      return environment.NOTION_MCP_ACCESS_TOKEN;
    }

    throw new Error(
      "Notion is not configured. Set NOTION_OAUTH_REDIRECT_URI, or provide NOTION_MCP_ACCESS_TOKEN."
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
        clientId: storedTokens.client?.client_id,
        clientSecret: storedTokens.client?.client_secret,
        refreshToken: storedTokens.refresh_token,
      });

      const refreshedSnapshot = {
        ...buildTokenSnapshot(refreshedTokenResponse, storedTokens.refresh_token),
        client: storedTokens.client ?? null,
      };
      await writeStoredTokens(refreshedSnapshot);
      return refreshedSnapshot.access_token;
    } catch (error) {
      if (error.message !== "NOTION_REAUTH_REQUIRED") {
        throw error;
      }

      await clearStoredTokens();
    }
  } else if (storedTokens?.refresh_token) {
    await clearStoredTokens();
  }

  if (!interactive) {
    throw new Error(
      "Notion is not connected yet. Run the CLI auth flow first."
    );
  }

  const { authorizationUrl, state } = await beginNotionAuthorization(environment);
  console.log("\nNotion authorization is required.");
  console.log("Open this URL in your browser, approve access, and wait for the callback:\n");
  console.log(authorizationUrl);
  console.log("");
  console.log(`Waiting for state: ${state}`);

  throw new Error(
    "Notion needs browser authorization. Complete the OAuth flow from your configured callback URL."
  );
}

export function isNotionOAuthConfigured(environment = process.env) {
  return hasOAuthConfiguration(environment) || Boolean(environment.NOTION_MCP_ACCESS_TOKEN);
}
