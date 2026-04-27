//F:\job work\jbo3\Slack-Ai\src\providers\slack-mcp-provider.js
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const slackMcpProvider = {
  label: "slack",
  displayName: "Slack MCP",
  transportType: "stdio",
  validateEnvironment(environment = process.env) {
    const missing = [];

    if (!environment.SLACK_BOT_TOKEN) {
      missing.push("SLACK_BOT_TOKEN");
    }

    if (!environment.SLACK_TEAM_ID) {
      missing.push("SLACK_TEAM_ID");
    }

    return missing;
  },
  createTransport(environment = process.env) {
    return new StdioClientTransport({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-slack"],
      env: {
        ...environment,
        SLACK_BOT_TOKEN: environment.SLACK_BOT_TOKEN,
        SLACK_TEAM_ID: environment.SLACK_TEAM_ID,
      },
    });
  },
};
