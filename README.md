# Slack AI MCP Assistant

A Node.js CLI assistant that uses OpenRouter plus MCP providers to work across Slack, GitHub, Notion, and Ting from one chat interface.

## Features

- Chat with an AI assistant from the terminal
- Route requests to Slack and GitHub MCP providers by default
- Optionally connect Notion and Ting with OAuth or access tokens
- Browse and switch OpenRouter tool-capable models at runtime
- Keep short conversation history during a session

## Tech Stack

- Node.js
- OpenRouter
- Model Context Protocol (MCP)
- `@modelcontextprotocol/sdk`

## Project Structure

```text
client.js                  CLI entry point
src/agent/                 agent runtime and model selection helpers
src/mcp/                   MCP registry and tool adapters
src/providers/             Slack, GitHub, Notion, and Ting providers
src/auth/                  Notion and Ting OAuth helpers
```

## Requirements

- Node.js 18+
- An OpenRouter API key
- Credentials for the providers you want to use

## Environment Variables

Create a `.env` file in the project root.

### Required

```env
OPENROUTER_API_KEY=your_openrouter_api_key
SLACK_BOT_TOKEN=your_slack_bot_token
SLACK_TEAM_ID=your_slack_team_id
GITHUB_MCP_TOKEN=your_github_mcp_token
```

### Optional: Notion

Use either OAuth or a direct access token.

```env
NOTION_OAUTH_REDIRECT_URI=http://localhost:3000/callback
```

or

```env
NOTION_MCP_ACCESS_TOKEN=your_notion_access_token
```

### Optional: Ting

Use either OAuth or a direct access token.

```env
TING_REDIRECT_URI=http://localhost:3000/callback
TING_CLIENT_ID=your_ting_client_id
TING_CLIENT_SECRET=your_ting_client_secret
```

or

```env
TING_MCP_ACCESS_TOKEN=your_ting_access_token
```

## Installation

```bash
npm install
```

## Run

```bash
npm run chat
```

When the CLI starts, it lets you choose an OpenRouter model with tool support.

## CLI Commands

- `exit` to quit
- `/models` to show free models
- `/models all` to show all models
- `/models paid` to show paid models
- `/model` to switch models

## Example Prompts

- `Send a message to the #general Slack channel`
- `List open pull requests in my GitHub repo`
- `Create a Notion page called Weekly Plan`
- `Check my Ting availability for tomorrow`

## Notes

- Slack and GitHub providers are loaded by default when their environment variables are present.
- Notion and Ting are added only when their OAuth or access-token configuration is available.
- OAuth token files are stored locally and are ignored by Git.

## Suggested Repository Names

- `slack-ai-mcp-assistant`
- `workspace-mcp-assistant`
- `slack-github-notion-ai`
- `openrouter-mcp-cli`
- `unified-mcp-assistant`

If you want the clearest and most professional option, use `slack-ai-mcp-assistant`.
