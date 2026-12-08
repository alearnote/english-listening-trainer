const assert = require("node:assert/strict");
const test = require("node:test");
const { createToeicGenerator } = require("../lib/toeic-generation");

function generator(verify, configuredModel, { ok = true, data } = {}) {
  return createToeicGenerator({
    apiKey: "test-key",
    configuredModel,
    fetchImpl: async (url, init) => {
      assert.equal(init.headers.Authorization, "Bearer test-key");
      assert.equal(init.method, "POST");
      assert.ok(init.signal);
      verify(url, JSON.parse(init.body));
      return { ok, status: ok ? 200 : 429, json: async () => data || {
        status: "completed",
        output_text: '{"questions":[]}',
        choices: [{ message: { content: '{"questions":[]}' } }],
      } };
    },
    parseJson: JSON.parse,
    outputText: (d) => d.output_text,
  });
}

for (const current of [undefined, "gpt-4.1-mini", "gpt-4.1-mini-2025-04-14"]) {
  test("migrates default or retiring TOEIC model: " + current, async () => {
    const run = generator((url, body) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(body.model, "gpt-6-luna");
      assert.deepEqual(body.text, { format: { type: "json_object" } });
      assert.deepEqual(body.reasoning, { effort: "none" });
      assert.equal(body.temperature, undefined);
      assert.deepEqual(body.input[0].content, [{ type: "input_text", text: "Return JSON" }]);
    }, current);
    assert.deepEqual(await run("Return JSON", null), { questions: [] });
  });
}

test("includes the original Part 1 image in the Responses payload", async () => {
  const photo = "data:image/png;base64,AAAA";
  const run = generator((_, body) => {
    assert.deepEqual(body.input[0].content[1], {
      type: "input_image", image_url: photo, detail: "auto",
    });
  });
  await run("Review the photo and return JSON", photo);
});

test("retains the Chat Completions contract for an unaffected explicit override", async () => {
  const run = generator((url, body) => {
    assert.ok(url.endsWith("/chat/completions"));
    assert.equal(body.model, "gpt-5.6-luna");
    assert.equal(body.messages[0].content[1].image_url.url, "photo");
    assert.deepEqual(body.response_format, { type: "json_object" });
  }, "gpt-5.6-luna");
  await run("Return JSON", "photo");
});

test("rejects incomplete responses and preserves the upstream HTTP error", async () => {
  await assert.rejects(generator(() => {}, null, { data: { status: "incomplete" } })("Return JSON"), /完了/);
  await assert.rejects(generator(() => {}, null, {
    ok: false, data: { error: { message: "rate limited" } },
  })("Return JSON"), /rate limited/);
});
