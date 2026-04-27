import readline from "readline";
import dotenv from "dotenv";
import { AgentRuntime } from "./src/agent/agent-runtime.js";
import { fetchOpenRouterModels } from "./src/agent/openrouter-models.js";
import { MCPClientRegistry } from "./src/mcp/mcp-client-registry.js";
import { slackMcpProvider } from "./src/providers/slack-mcp-provider.js";
import { githubMcpProvider } from "./src/providers/github-mcp-provider.js";
import { notionMcpProvider } from "./src/providers/notion-mcp-provider.js";
import { tingMcpProvider } from "./src/providers/ting-mcp-provider.js";
import { isNotionOAuthConfigured } from "./src/auth/notion-oauth.js";
import { isTingOAuthConfigured } from "./src/auth/ting-oauth.js";

dotenv.config();

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function ask(question) {
  return new Promise((resolve) => {
    rl.question(question, resolve);
  });
}

function shouldOfferModelSwitch(error) {
  const message = String(error?.message ?? "");

  return (
    /OpenRouter error for selected model/i.test(message) &&
    /(429|rate limit|free-models-per-day|no endpoints found|support tool use|provider returned error|provider error)/i.test(
      message
    )
  );
}

async function offerModelSwitch(apiKey, agentRuntime) {
  const response = String(
    await ask("This model failed. Switch to another free model now? [Y/n]: ")
  ).trim().toLowerCase();

  if (response === "n" || response === "no") {
    return false;
  }

  const selection = await chooseOpenRouterModel(apiKey);
  selectedModel = selection.selectedModel;
  availableModels = selection.models;
  agentRuntime.setModel(selectedModel.id);
  conversationHistory = [];
  console.log(`Switched model to ${selectedModel.id}. Conversation history was cleared.\n`);
  return true;
}

function filterModels(models, mode = "all") {
  if (mode === "free") {
    return models.filter((model) => model.isFree);
  }

  if (mode === "paid") {
    return models.filter((model) => !model.isFree);
  }

  return models;
}

function summarizeModelGroups(models) {
  const freeCount = models.filter((model) => model.isFree).length;
  const paidCount = models.length - freeCount;
  return `free: ${freeCount}, paid: ${paidCount}, total: ${models.length}`;
}

function pad(value, width) {
  return String(value).padEnd(width, " ");
}

function printModelOptions(models, mode = "all") {
  const filteredModels = filterModels(models, mode);
  const title =
    mode === "free"
      ? "Available OpenRouter FREE models with tool support"
      : mode === "paid"
        ? "Available OpenRouter PAID models with tool support"
        : "Available OpenRouter models with tool support";

  console.log(`\n${title}:`);
  console.log(`${summarizeModelGroups(models)}\n`);

  if (filteredModels.length === 0) {
    console.log("No models found for this filter.\n");
    return;
  }

  console.log(
    `${pad("#", 4)}${pad("Provider", 14)}${pad("Model", 42)}${pad("Context", 12)}Pricing`
  );
  console.log("-".repeat(96));

  filteredModels.forEach((model, index) => {
    const contextText = model.contextLength ? `${model.contextLength.toLocaleString()} ctx` : "ctx n/a";
    const pricingText =
      model.isFree
        ? "free"
        : `prompt ${model.promptPrice} | completion ${model.completionPrice}`;

    console.log(
      `${pad(`${index + 1}.`, 4)}${pad(model.provider, 14)}${pad(model.id, 42)}${pad(contextText, 12)}${pricingText}`
    );
  });

  console.log("");
}

async function chooseOpenRouterModel(apiKey) {
  const models = await fetchOpenRouterModels(apiKey);

  if (models.length === 0) {
    throw new Error("OpenRouter returned no tool-capable models.");
  }

  const freeModels = filterModels(models, "free");
  if (freeModels.length === 0) {
    throw new Error("OpenRouter returned no free tool-capable models.");
  }

  printModelOptions(models, "free");

  while (true) {
    const response = String(
      await ask(
        `Select free model [1-${freeModels.length}], type "all" to view all models, or press Enter for 1: `
      )
    ).trim();

    if (!response) {
      return {
        selectedModel: freeModels[0],
        models,
      };
    }

    if (response === "free") {
      printModelOptions(models, "free");
      continue;
    }

    if (response === "paid" || response === "all") {
      printModelOptions(models, response === "paid" ? "paid" : "all");
      continue;
    }

    const selectedIndex = Number(response);
    if (Number.isInteger(selectedIndex) && selectedIndex >= 1 && selectedIndex <= freeModels.length) {
      return {
        selectedModel: freeModels[selectedIndex - 1],
        models,
      };
    }

    const selectedById = models.find((model) => model.id === response);
    if (selectedById) {
      return {
        selectedModel: selectedById,
        models,
      };
    }

    console.log("Please enter a valid model number or exact model id.");
  }
}



// Initialize MCP client registry with available providers
const providers = [slackMcpProvider, githubMcpProvider];
if (isNotionOAuthConfigured(process.env)) {
  providers.push(notionMcpProvider);
}
if (isTingOAuthConfigured(process.env)) {
  providers.push(tingMcpProvider);
}

const clientRegistry = new MCPClientRegistry({
  providers,
  environment: process.env,
});

const activeProviderNames = providers.map((provider) => provider.displayName).join(", ");

let selectedModel = null;
let availableModels = [];

try {
  const selection = await chooseOpenRouterModel(process.env.OPENROUTER_API_KEY);
  selectedModel = selection.selectedModel;
  availableModels = selection.models;
} catch (error) {
  console.log(`\nModel selection failed: ${error.message}`);
  console.log("Falling back to the local hardcoded OpenRouter fallback list.\n");
}

const agentRuntime = new AgentRuntime({
  clientRegistry,
  openRouterApiKey: process.env.OPENROUTER_API_KEY,
  systemPrompt:
    `You are a helpful assistant with access to these MCP providers: ${activeProviderNames}. Use the most relevant provider for the user's request, and explain results clearly.`,
  appName: "Slack GitHub Notion Ting MCP Assistant",
  model: selectedModel?.id ?? null,
});

let conversationHistory = [];

console.log(`\nChat (${providers.map((provider) => provider.label).join(", ")}). Type "exit" to quit.\n`);
if (selectedModel) {
  console.log(`Selected model: ${selectedModel.id}\n`);
}
console.log('Commands: "/models" for free models, "/models all", "/models paid", "/model" to switch model.\n');
rl.setPrompt("You > ");
rl.prompt();

rl.on("line", async (input) => {
  const trimmedInput = input.trim();

  if (trimmedInput === "exit") {
    await clientRegistry.closeAllConnections();
    process.exit(0);
  }

  if (
    trimmedInput === "/models" ||
    trimmedInput === "/models free" ||
    trimmedInput === "/models paid" ||
    trimmedInput === "/models all"
  ) {
    if (availableModels.length === 0) {
      console.log("No OpenRouter models are cached yet.\n");
    } else {
      const mode =
        trimmedInput === "/models paid"
          ? "paid"
          : trimmedInput === "/models all"
            ? "all"
            : "free";
      printModelOptions(availableModels, mode);
    }
    rl.prompt();
    return;
  }

  if (trimmedInput === "/model") {
    try {
      const selection = await chooseOpenRouterModel(process.env.OPENROUTER_API_KEY);
      selectedModel = selection.selectedModel;
      availableModels = selection.models;
      agentRuntime.setModel(selectedModel.id);
      conversationHistory = [];
      console.log(`Switched model to ${selectedModel.id}. Conversation history was cleared.\n`);
    } catch (error) {
      console.log(`Could not switch model: ${error.message}\n`);
    }
    rl.prompt();
    return;
  }

  if (!trimmedInput) {
    rl.prompt();
    return;
  }

  try {
    process.stdout.write("AI  > thinking...\r");
    const turnResult = await agentRuntime.runTurn(trimmedInput, conversationHistory);
    conversationHistory = turnResult.conversationHistory;
    process.stdout.clearLine(0);
    process.stdout.cursorTo(0);
    console.log(`AI  > ${turnResult.answer}\n`);
  } catch (error) {
    process.stdout.clearLine(0);
    process.stdout.cursorTo(0);
    console.log(`Error: ${error.message}\n`);

    if (shouldOfferModelSwitch(error)) {
      try {
        await offerModelSwitch(process.env.OPENROUTER_API_KEY, agentRuntime);
      } catch (switchError) {
        console.log(`Could not switch model: ${switchError.message}\n`);
      }
    }
  }

  rl.prompt();
});

rl.on("close", async () => {
  await clientRegistry.closeAllConnections();
  process.exit(0);
});
