function buildSchemaHint(inputSchema = {}) {
  const requiredFields = Array.isArray(inputSchema.required) ? inputSchema.required : [];
  const propertyNames = inputSchema.properties ? Object.keys(inputSchema.properties) : [];
  const hints = [];

  if (requiredFields.length > 0) {
    hints.push(`Required arguments: ${requiredFields.join(", ")}.`);
  }

  if (propertyNames.length > 0) {
    hints.push(`Available arguments: ${propertyNames.join(", ")}.`);
  }

  return hints.join(" ");
}

function buildToolSpecificHint(toolRecord) {
  if (toolRecord.toolLabel === "notion.notion-create-pages") {
    return "Do not call this tool unless you have a valid Notion parent. If the parent page or database is unknown, ask the user or find it first.";
  }

  return "";
}

export function toLlmToolDefinition(toolRecord) {
  const schemaHint = buildSchemaHint(toolRecord.inputSchema);
  const toolSpecificHint = buildToolSpecificHint(toolRecord);

  return {
    type: "function",
    function: {
      name: toolRecord.toolLabel,
      description: [
        `[${toolRecord.providerLabel.toUpperCase()}] ${toolRecord.description ?? "MCP tool"}`,
        schemaHint,
        toolSpecificHint,
      ]
        .filter(Boolean)
        .join(" "),
      parameters: toolRecord.inputSchema,
    },
  };
}

export function toLlmToolDefinitions(toolRecords) {
  return toolRecords.map(toLlmToolDefinition);
}
