const DEFAULT_TOEIC_MODEL = "gpt-6-luna";
const RETIRING_TOEIC_MODELS = new Set(["gpt-4.1-mini", "gpt-4.1-mini-2025-04-14"]);

function createToeicGenerator({ apiKey, configuredModel, fetchImpl, parseJson, outputText }) {
  const override = configuredModel?.trim();
  const model = !override || RETIRING_TOEIC_MODELS.has(override) ? DEFAULT_TOEIC_MODEL : override;
  // Keep the existing Chat Completions contract for explicit, unaffected overrides.
  const useResponses = model === DEFAULT_TOEIC_MODEL || model.startsWith(DEFAULT_TOEIC_MODEL + "-");

  return async (prompt, photo) => {
    const body = useResponses ? {
      model,
      reasoning: { effort: "none" },
      text: { format: { type: "json_object" } },
      input: [{
        role: "user",
        content: [
          { type: "input_text", text: prompt },
          ...(photo ? [{ type: "input_image", image_url: photo, detail: "auto" }] : []),
        ],
      }],
    } : {
      model,
      messages: [{
        role: "user",
        content: photo ? [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: photo } },
        ] : prompt,
      }],
      response_format: { type: "json_object" },
      temperature: 0.7,
    };
    const endpoint = useResponses ? "responses" : "chat/completions";
    const response = await fetchImpl("https://api.openai.com/v1/" + endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || "AI API error (" + response.status + ")");
    if (useResponses && data.status !== "completed") {
      throw new Error("TOEIC出題APIの応答が完了しませんでした。");
    }
    return parseJson(useResponses ? outputText(data) : data.choices?.[0]?.message?.content);
  };
}

module.exports = { createToeicGenerator };
