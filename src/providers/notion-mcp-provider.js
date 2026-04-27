import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ensureNotionAccessToken,
  isNotionOAuthConfigured,
} from "../auth/notion-oauth.js";

const NOTION_MCP_ENDPOINT = "https://mcp.notion.com/mcp";

export const notionMcpProvider = {
  label: "notion",
  displayName: "Notion MCP",
  transportType: "streamable-http",
  validateEnvironment(environment = process.env) {
    const missing = [];

    if (!isNotionOAuthConfigured(environment)) {
      missing.push("NOTION_OAUTH_CLIENT_ID or NOTION_MCP_ACCESS_TOKEN");
    }

    return missing;
  },
  async prepareEnvironment(environment = process.env) {
    const accessToken = await ensureNotionAccessToken(environment);

    return {
      ...environment,
      NOTION_MCP_ACCESS_TOKEN: accessToken,
    };
  },
  createTransport(environment = process.env) {
    return new StreamableHTTPClientTransport(new URL(NOTION_MCP_ENDPOINT), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${environment.NOTION_MCP_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
      },
    });
  },
};
