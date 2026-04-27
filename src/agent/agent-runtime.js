import { OPENROUTER_FALLBACK_MODELS } from "./model-fallbacks.js";

function extractAssistantMessage(completion) {
  const assistantMessage = completion?.choices?.[0]?.message;

  if (!assistantMessage) {
    const errorDetails =
      completion?.error?.message ??
      completion?.message ??
      JSON.stringify(completion).slice(0, 500);

    throw new Error(`OpenRouter returned an unexpected response shape: ${errorDetails}`);
  }

  return assistantMessage;
}

function hasVisibleAssistantContent(message) {
  return typeof message?.content === "string" && message.content.trim().length > 0;
}

function buildClarifyingAnswer(toolLabel, toolText) {
  if (
    toolLabel === "notion.notion-create-pages" &&
    /input validation error|invalid arguments/i.test(toolText)
  ) {
    return "I need a valid Notion destination before I can create that page. Tell me which Notion page or database to create it in, or ask me to find the right parent first.";
  }

  return null;
}

function extractQuotedOrNamedTarget(userMessage) {
  if (typeof userMessage !== "string") {
    return null;
  }

  const quotedMatch = userMessage.match(/["']([^"']+)["']/);
  if (quotedMatch?.[1]) {
    return quotedMatch[1].trim();
  }

  const patterns = [
    /database(?: named)?\s+([a-z0-9 _-]+?)(?:\s+and|\s+with|\s+in|\s*$)/i,
    /page(?: named)?\s+([a-z0-9 _-]+?)(?:\s+and|\s+with|\s+in|\s*$)/i,
    /(?:in|into)\s+([a-z0-9 _-]+?)(?:\s+database|\s+page|\s*$)/i,
  ];

  for (const pattern of patterns) {
    const match = userMessage.match(pattern);
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  return null;
}

function extractEntityNameAfterKeyword(userMessage, keyword) {
  if (typeof userMessage !== "string") {
    return null;
  }

  const patterns = [
    new RegExp(`${keyword}\\s+["']([^"']+)["']`, "i"),
    new RegExp(`${keyword}\\s+([a-z0-9 _-]+?)(?:\\s+in|\\s+to|\\s+and|\\s*$)`, "i"),
  ];

  for (const pattern of patterns) {
    const match = userMessage.match(pattern);
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  return null;
}

function parseJsonText(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function inferTitlePropertyFromFetchText(fetchText) {
  const displayPropertiesMatch = fetchText.match(/"displayProperties":\[(.*?)\]/s);
  if (displayPropertiesMatch?.[1]) {
    try {
      const properties = JSON.parse(`[${displayPropertiesMatch[1]}]`);
      const preferred = properties.find((property) =>
        /task name|title|name/i.test(String(property))
      );

      if (preferred) {
        return preferred;
      }
    } catch {
      // Ignore parse issues and fall through to heuristics.
    }
  }

  const textMatch = fetchText.match(/\b(Task name|Title|Name)\b/i);
  if (textMatch?.[1]) {
    return textMatch[1];
  }

  return "title";
}

async function tryAutoCreateInResolvedNotionDatabase({
  clientRegistry,
  userMessage,
}) {
  const parentName = extractQuotedOrNamedTarget(userMessage);
  const pageTitle =
    extractEntityNameAfterKeyword(userMessage, "named") ||
    extractEntityNameAfterKeyword(userMessage, "called");

  if (!parentName || !pageTitle) {
    return null;
  }

  try {
    const searchResult = await clientRegistry.invokeToolByLabel("notion.notion-search", {
      query: parentName,
    });
    const searchData = parseJsonText(searchResult.textContent);
    const matchedResult = searchData?.results?.find(
      (result) =>
        result?.type === "database" &&
        String(result?.title ?? "").toLowerCase() === parentName.toLowerCase()
    );

    if (!matchedResult?.id) {
      return null;
    }

    const fetchResult = await clientRegistry.invokeToolByLabel("notion.notion-fetch", {
      id: matchedResult.id,
    });
    const fetchData = parseJsonText(fetchResult.textContent);
    const fetchText = String(fetchData?.text ?? "");
    const titleProperty = inferTitlePropertyFromFetchText(fetchText);

    const createResult = await clientRegistry.invokeToolByLabel("notion.notion-create-pages", {
      parent: {
        database_id: matchedResult.id,
      },
      pages: [
        {
          properties: {
            [titleProperty]: pageTitle,
          },
        },
      ],
    });

    return {
      pageTitle,
      parentName,
      titleProperty,
      createText: createResult.textContent || "",
    };
  } catch {
    return null;
  }
}

async function tryResolveNotionParentFromMessage({
  clientRegistry,
  userMessage,
}) {
  const targetName = extractQuotedOrNamedTarget(userMessage);
  if (!targetName) {
    return null;
  }

  try {
    const searchResult = await clientRegistry.invokeToolByLabel("notion.notion-search", {
      query: targetName,
    });

    return {
      targetName,
      searchText: searchResult.textContent || "",
    };
  } catch {
    return null;
  }
}

function parseInlineToolCalls(content) {
  if (typeof content !== "string") {
    return [];
  }

  const match = content.match(/CALL>\s*(\[.*\]|\{.*\})/s);
  if (!match) {
    return [];
  }

  try {
    const parsed = JSON.parse(match[1]);
    const toolCalls = Array.isArray(parsed) ? parsed : [parsed];

    return toolCalls
      .filter((toolCall) => toolCall?.name)
      .map((toolCall, index) => ({
        id: `inline-call-${index}`,
        type: "function",
        function: {
          name: toolCall.name,
          arguments: JSON.stringify(toolCall.arguments ?? {}),
        },
      }));
  } catch {
    return [];
  }
}

function getProviderIntent(userMessage) {
  const text = String(userMessage ?? "").toLowerCase();
  const providerPatterns = [
    {
      providerLabel: "ting",
      patterns: [
        /\bmeeting\b/,
        /\bschedule\b/,
        /\bcalendar\b/,
        /\bavailability\b/,
        /\bbook\b/,
        /\breschedule\b/,
        /\bappointment\b/,
        /\bevent\b/,
      ],
    },
    {
      providerLabel: "slack",
      patterns: [
        /\bslack\b/,
        /\bchannel\b/,
        /\bdm\b/,
        /\bmessage\b/,
        /\bthread\b/,
        /\bworkspace\b/,
      ],
    },
    {
      providerLabel: "github",
      patterns: [
        /\bgithub\b/,
        /\brepo\b/,
        /\brepository\b/,
        /\bpull request\b/,
        /\bpr\b/,
        /\bissue\b/,
        /\bcommit\b/,
        /\bbranch\b/,
        /\bworkflow\b/,
      ],
    },
    {
      providerLabel: "notion",
      patterns: [
        /\bnotion\b/,
        /\bdatabase\b/,
        /\bpage\b/,
        /\bdoc\b/,
        /\bdocument\b/,
        /\bwiki\b/,
      ],
    },
  ];

  for (const providerPattern of providerPatterns) {
    if (providerPattern.patterns.some((pattern) => pattern.test(text))) {
      return providerPattern.providerLabel;
    }
  }

  return null;
}

function prioritizeToolDefinitions(toolDefinitions, preferredProviderLabel) {
  if (!preferredProviderLabel) {
    return toolDefinitions;
  }

  const matchingTools = toolDefinitions.filter(
    (toolDefinition) =>
      toolDefinition.function?.name?.startsWith(`${preferredProviderLabel}.`)
  );

  if (matchingTools.length === 0) {
    return toolDefinitions;
  }

  return matchingTools;
}

async function callOpenRouterWithFallback({
  apiKey,
  appName,
  messages,
  toolDefinitions,
  preferredModel,
  modelIndex = 0,
}) {
  if (preferredModel) {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "http://localhost",
        "X-Title": appName,
      },
      body: JSON.stringify({
        model: preferredModel,
        messages,
        tools: toolDefinitions,
        tool_choice: "auto",
        max_tokens: 1024,
        provider: {
          require_parameters: true,
        },
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(
        `OpenRouter error for selected model "${preferredModel}" (${response.status}): ${JSON.stringify(data.error?.message ?? data)}`
      );
    }

    return data;
  }

  if (modelIndex >= OPENROUTER_FALLBACK_MODELS.length) {
    throw new Error(
      "All configured OpenRouter fallback models are rate-limited. Please wait and try again."
    );
  }

  const model = OPENROUTER_FALLBACK_MODELS[modelIndex];
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "http://localhost",
      "X-Title": appName,
    },
    body: JSON.stringify({
      model,
      messages,
      tools: toolDefinitions,
      tool_choice: "auto",
      max_tokens: 1024,
      provider: {
        require_parameters: true,
      },
    }),
  });

  const data = await response.json();

  const shouldTryNextModel =
    response.status === 429 ||
    (response.status === 404 &&
      /support tool use|no endpoints found/i.test(
        String(data?.error?.message ?? data?.message ?? data)
      )) ||
    (response.status === 400 &&
      /provider returned error|provider error/i.test(
        String(data?.error?.message ?? data?.message ?? data)
      ));

  if (shouldTryNextModel) {
    console.log(`   Warning: ${model} is unavailable for tool use, trying the next fallback model.`);
    return callOpenRouterWithFallback({
      apiKey,
      appName,
      messages,
      toolDefinitions,
      modelIndex: modelIndex + 1,
    });
  }

  if (!response.ok) {
    throw new Error(
      `OpenRouter error (${response.status}): ${JSON.stringify(data.error?.message ?? data)}`
    );
  }

  return data;
}

export class AgentRuntime {
  constructor({
    clientRegistry,
    openRouterApiKey,
    systemPrompt,
    appName = "Unified MCP Assistant",
    maxSteps = 10,
    model = null,
  }) {
    if (!clientRegistry) {
      throw new Error("AgentRuntime requires a clientRegistry.");
    }

    if (!openRouterApiKey) {
      throw new Error("AgentRuntime requires OPENROUTER_API_KEY.");
    }

    this.clientRegistry = clientRegistry;
    this.openRouterApiKey = openRouterApiKey;
    this.systemPrompt = systemPrompt;
    this.appName = appName;
    this.maxSteps = maxSteps;
    this.model = model;
  }

  setModel(model) {
    this.model = model;
  }

  async runTurn(userMessage, conversationHistory = []) {
    const unifiedToolDefinitions = await this.clientRegistry.getLlmToolDefinitions();
    const preferredProviderLabel = getProviderIntent(userMessage);
    const toolDefinitions = prioritizeToolDefinitions(
      unifiedToolDefinitions,
      preferredProviderLabel
    );
    const messages = [
      { role: "system", content: this.systemPrompt },
      ...conversationHistory,
      { role: "user", content: userMessage },
    ];
    let lastProviderLabel = null;

    for (let step = 0; step < this.maxSteps; step += 1) {
      const completion = await callOpenRouterWithFallback({
        apiKey: this.openRouterApiKey,
        appName: this.appName,
        messages,
        toolDefinitions,
        preferredModel: this.model,
      });

      const assistantMessage = extractAssistantMessage(completion);
      const normalizedToolCalls =
        assistantMessage.tool_calls?.length > 0
          ? assistantMessage.tool_calls
          : parseInlineToolCalls(assistantMessage.content);
      messages.push(assistantMessage);

      if ((!normalizedToolCalls || normalizedToolCalls.length === 0) && !hasVisibleAssistantContent(assistantMessage)) {
        return {
          answer:
            "The model returned an empty response for this request. This is usually a model/provider routing issue, not a Notion create issue. Please try again, or rephrase the request more simply.",
          conversationHistory: messages.slice(1),
          lastProviderLabel,
        };
      }

      if (!normalizedToolCalls || normalizedToolCalls.length === 0) {
        return {
          answer: assistantMessage.content ?? "(no response)",
          conversationHistory: messages.slice(1),
          lastProviderLabel,
        };
      }

      for (const toolCall of normalizedToolCalls) {
        const toolLabel = toolCall.function.name;
        let parsedArguments = {};

        try {
          parsedArguments = JSON.parse(toolCall.function.arguments);
        } catch {
          parsedArguments = {};
        }

        console.log(`\n[tool] ${toolLabel}`);
        console.log(`       args: ${JSON.stringify(parsedArguments)}`);

        let toolText;
        try {
          const toolResult = await this.clientRegistry.invokeToolByLabel(
            toolLabel,
            parsedArguments
          );
          lastProviderLabel = toolResult.providerLabel;
          toolText = toolResult.textContent || "(tool returned no text content)";
        } catch (error) {
          toolText = `Tool error: ${error.message}`;
        }

        console.log(`       result: ${toolText.slice(0, 160)}`);

        const clarifyingAnswer = buildClarifyingAnswer(toolLabel, toolText);
        if (clarifyingAnswer) {
          const autoCreatedNotionItem = await tryAutoCreateInResolvedNotionDatabase({
            clientRegistry: this.clientRegistry,
            userMessage,
          });

          if (autoCreatedNotionItem) {
            return {
              answer: `I found the Notion database "${autoCreatedNotionItem.parentName}" and created "${autoCreatedNotionItem.pageTitle}" in it.${autoCreatedNotionItem.createText ? ` Result: ${autoCreatedNotionItem.createText}` : ""}`,
              conversationHistory: messages.slice(1),
              lastProviderLabel: "notion",
            };
          }

          const notionParentResolution = await tryResolveNotionParentFromMessage({
            clientRegistry: this.clientRegistry,
            userMessage,
          });

          if (notionParentResolution?.searchText) {
            return {
              answer: `I found a possible Notion destination for "${notionParentResolution.targetName}", but I still need the exact parent structure that the create tool expects. Search result: ${notionParentResolution.searchText}`,
              conversationHistory: messages.slice(1),
              lastProviderLabel: "notion",
            };
          }

          return {
            answer: clarifyingAnswer,
            conversationHistory: messages.slice(1),
            lastProviderLabel,
          };
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: toolText,
        });
      }
    }

    return {
      answer: "The assistant reached the maximum number of reasoning steps without finishing.",
      conversationHistory: messages.slice(1),
      lastProviderLabel,
    };
  }
}
