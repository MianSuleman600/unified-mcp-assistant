function formatPrice(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number === 0) {
    return "free";
  }

  if (number < 0.000001) {
    return number.toExponential(2);
  }

  return number.toFixed(6);
}

function isFreeModel(model) {
  const prompt = Number(model?.pricing?.prompt ?? 0);
  const completion = Number(model?.pricing?.completion ?? 0);
  const request = Number(model?.pricing?.request ?? 0);

  return prompt === 0 && completion === 0 && request === 0;
}

function supportsToolCalling(model) {
  return Array.isArray(model?.supported_parameters) && model.supported_parameters.includes("tools");
}

export async function fetchOpenRouterModels(apiKey) {
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is required to fetch OpenRouter models.");
  }

  const response = await fetch(
    "https://openrouter.ai/api/v1/models?supported_parameters=tools&output_modalities=text",
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `OpenRouter models request failed (${response.status}): ${JSON.stringify(data?.error?.message ?? data)}`
    );
  }

  const models = Array.isArray(data?.data) ? data.data : [];

  return models
    .filter(supportsToolCalling)
    .map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      label: isFreeModel(model) ? "FREE" : "PAID",
      isFree: isFreeModel(model),
      provider: String(model.id ?? "").split("/")[0] || "unknown",
      contextLength: model.context_length ?? model.top_provider?.context_length ?? null,
      promptPrice: formatPrice(model.pricing?.prompt),
      completionPrice: formatPrice(model.pricing?.completion),
      supportsTools: true,
    }))
    .sort((left, right) => {
      if (left.isFree !== right.isFree) {
        return left.isFree ? -1 : 1;
      }

      return left.id.localeCompare(right.id);
    });
}
