import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const GITHUB_MCP_ENDPOINT = "https://api.githubcopilot.com/mcp/";

export const githubMcpProvider = {
  label: "github",
  displayName: "GitHub MCP",
  transportType: "streamable-http",
  validateEnvironment(environment = process.env) {
    const missing = [];

    if (!environment.GITHUB_MCP_TOKEN) {
      missing.push("GITHUB_MCP_TOKEN");
    }

    return missing;
  },
  createTransport(environment = process.env) {
    return new StreamableHTTPClientTransport(new URL(GITHUB_MCP_ENDPOINT), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${environment.GITHUB_MCP_TOKEN}`,
          "Content-Type": "application/json",
        },
      },
    });
  },
};
