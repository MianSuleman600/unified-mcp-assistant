//F:\job work\jbo3\Slack-Ai\src\mcp\mcp-client-registry.js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { toLlmToolDefinitions } from "./mcp-tool-adapter.js";

function createClientMetadata(provider) {
  return {
    name: `${provider.label}-mcp-client`,
    version: "1.0.0",
  };
}

function extractTextContent(result) {
  const content = Array.isArray(result?.content) ? result.content : [];

  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function tryParseJsonValue(value) {
  if (typeof value !== "string") {
    return value;
  }

  const trimmed = value.trim();
  if (
    !((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")))
  ) {
    return value;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function normalizeNotionCreateArguments(argumentsObject = {}) {
  const normalized = {
    ...argumentsObject,
  };

  normalized.parent = tryParseJsonValue(normalized.parent);
  normalized.pages = tryParseJsonValue(normalized.pages);

  if (!Array.isArray(normalized.pages)) {
    normalized.pages = [];
  }

  normalized.pages = normalized.pages.map((page) => ({
    ...page,
    properties: page?.properties ? { ...page.properties } : {},
  }));

  return normalized;
}

function inferExactTitleProperty(fetchText) {
  const titlePropertyMatch = fetchText.match(/\b(Task name|Task Name|Title|Name)\b/);
  if (titlePropertyMatch?.[1]) {
    return titlePropertyMatch[1];
  }

  return null;
}

function parseFetchPayload(textContent) {
  try {
    return JSON.parse(textContent);
  } catch {
    return null;
  }
}

export class MCPClientRegistry {
  constructor({ providers = [], environment = process.env } = {}) {
    this.environment = environment;
    this.providers = new Map();
    this.connections = new Map();
    this.toolCatalog = new Map();

    for (const provider of providers) {
      this.registerProvider(provider);
    }
  }

  registerProvider(provider) {
    if (!provider?.label) {
      throw new Error("Provider registration failed: missing provider label.");
    }

    this.providers.set(provider.label, provider);
    return this;
  }

  async connectProvider(providerLabel) {
    const existingConnection = this.connections.get(providerLabel);
    if (existingConnection?.isConnected) {
      return existingConnection;
    }

    const provider = this.providers.get(providerLabel);
    if (!provider) {
      throw new Error(`Unknown MCP provider: ${providerLabel}`);
    }

    const preparedEnvironment = provider.prepareEnvironment
      ? await provider.prepareEnvironment(this.environment)
      : this.environment;

    const missingEnvironmentVariables = provider.validateEnvironment(preparedEnvironment);
    if (missingEnvironmentVariables.length > 0) {
      throw new Error(
        `Cannot connect ${providerLabel}. Missing environment variables: ${missingEnvironmentVariables.join(", ")}`
      );
    }

    const client = new Client(createClientMetadata(provider));
    const transport = provider.createTransport(preparedEnvironment);

    await client.connect(transport);

    const { tools } = await client.listTools();
    const connection = {
      providerLabel,
      providerDisplayName: provider.displayName,
      transportType: provider.transportType,
      client,
      tools,
      isConnected: true,
    };

    this.connections.set(providerLabel, connection);
    this.#indexProviderTools(connection);

    return connection;
  }

  async connectAllProviders() {
    return Promise.all(
      [...this.providers.keys()].map((providerLabel) => this.connectProvider(providerLabel))
    );
  }

  async listUnifiedTools() {
    await this.connectAllProviders();
    return [...this.toolCatalog.values()];
  }

  async getLlmToolDefinitions() {
    const tools = await this.listUnifiedTools();
    return toLlmToolDefinitions(tools);
  }

  async invokeToolByLabel(toolLabel, argumentsObject = {}) {
    if (!this.toolCatalog.has(toolLabel)) {
      await this.listUnifiedTools();
    }

    const toolRecord = this.toolCatalog.get(toolLabel);
    if (!toolRecord) {
      throw new Error(`Unknown tool label: ${toolLabel}`);
    }

    const provider = this.providers.get(toolRecord.providerLabel);
    const preparedArguments =
      toolLabel === "notion.notion-create-pages"
        ? await this.#prepareNotionCreateArguments(argumentsObject)
        : argumentsObject;

    const executeCall = async () => {
      const connection = await this.connectProvider(toolRecord.providerLabel);
      return connection.client.callTool({
        name: toolRecord.toolName,
        arguments: preparedArguments,
      });
    };

    let result;
    try {
      result = await executeCall();
    } catch (error) {
      const canRetryAuth =
        (provider?.label === "notion" || provider?.label === "ting") &&
        /invalid_token|unauthorized/i.test(error?.message ?? "");

      if (!canRetryAuth) {
        throw error;
      }

      await this.disconnectProvider(toolRecord.providerLabel);
      result = await executeCall();
    }

    return {
      toolLabel,
      providerLabel: toolRecord.providerLabel,
      toolName: toolRecord.toolName,
      rawResult: result,
      textContent: extractTextContent(result),
    };
  }

  async disconnectProvider(providerLabel) {
    const connection = this.connections.get(providerLabel);
    if (!connection) {
      return;
    }

    if (connection.isConnected) {
      await connection.client.close();
    }

    this.connections.delete(providerLabel);
  }

  async closeAllConnections() {
    await Promise.all(
      [...this.connections.values()].map(async (connection) => {
        if (connection.isConnected) {
          await connection.client.close();
        }
      })
    );

    this.connections.clear();
    this.toolCatalog.clear();
  }

  async #prepareNotionCreateArguments(argumentsObject) {
    const normalizedArguments = normalizeNotionCreateArguments(argumentsObject);
    const parent = normalizedArguments.parent;

    if (!parent || typeof parent !== "object") {
      return normalizedArguments;
    }

    const connection = await this.connectProvider("notion");

    let resolvedParent = { ...parent };
    let fetchText = "";

    if (resolvedParent.page_id && !resolvedParent.database_id && !resolvedParent.data_source_id) {
      try {
        const fetchResult = await connection.client.callTool({
          name: "notion-fetch",
          arguments: { id: resolvedParent.page_id },
        });
        fetchText = extractTextContent(fetchResult);
        const fetchPayload = parseFetchPayload(fetchText);

        if (fetchPayload?.metadata?.type === "database") {
          resolvedParent = {
            database_id: resolvedParent.page_id,
          };
        }
      } catch {
        // If fetch fails, keep the original parent and let Notion validate it.
      }
    } else if (resolvedParent.database_id) {
      try {
        const fetchResult = await connection.client.callTool({
          name: "notion-fetch",
          arguments: { id: resolvedParent.database_id },
        });
        fetchText = extractTextContent(fetchResult);
      } catch {
        // Ignore fetch errors here and continue with original args.
      }
    }

    const exactTitleProperty = fetchText ? inferExactTitleProperty(fetchText) : null;
    if (exactTitleProperty) {
      normalizedArguments.pages = normalizedArguments.pages.map((page) => {
        const properties = { ...(page.properties ?? {}) };
        const currentTitleKey = Object.keys(properties).find((key) =>
          /task name|title|name/i.test(key)
        );

        if (currentTitleKey && currentTitleKey !== exactTitleProperty) {
          properties[exactTitleProperty] = properties[currentTitleKey];
          delete properties[currentTitleKey];
        }

        return {
          ...page,
          properties,
        };
      });
    }

    return {
      ...normalizedArguments,
      parent: resolvedParent,
    };
  }

  #indexProviderTools(connection) {
    for (const tool of connection.tools) {
      const toolLabel = `${connection.providerLabel}.${tool.name}`;

      this.toolCatalog.set(toolLabel, {
        toolLabel,
        toolName: tool.name,
        providerLabel: connection.providerLabel,
        providerDisplayName: connection.providerDisplayName,
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
    }
  }
}
