import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ensureTingAccessToken,
  isTingOAuthConfigured,
} from "../auth/ting-oauth.js";

const TING_MCP_ENDPOINT = "https://api.meet-ting.com/mcp";

export const tingMcpProvider = {
  label: "ting",
  displayName: "Ting MCP",
  transportType: "streamable-http",
  validateEnvironment(environment = process.env) {
    const missing = [];

    if (!isTingOAuthConfigured(environment)) {
      missing.push("TING_REDIRECT_URI or TING_MCP_ACCESS_TOKEN");
    }

    return missing;
  },
  async prepareEnvironment(environment = process.env) {
    const accessToken = await ensureTingAccessToken(environment);

    return {
      ...environment,
      TING_MCP_ACCESS_TOKEN: accessToken,
    };
  },
  createTransport(environment = process.env) {
    return new StreamableHTTPClientTransport(new URL(TING_MCP_ENDPOINT), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${environment.TING_MCP_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
      },
    });
  },
};
