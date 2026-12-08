const { once } = require("node:events");
const assert = require("node:assert/strict");
const test = require("node:test");
const { WebSocket, WebSocketServer } = require("ws");

test("actual Express endpoints with local mock OpenAI services", async (t) => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const { port } = wss.address();
  const scripts = [];
  wss.on("connection", (socket) => {
    socket.on("message", (frame) => {
      const event = JSON.parse(frame);
      scripts.push(event.response.input[0].content[0].text);
      socket.send(JSON.stringify({
        type: "response.output_audio.delta",
        delta: Buffer.alloc(480).toString("base64"),
      }));
      socket.send(JSON.stringify({ type: "response.done", response: { status: "completed" } }));
    });
  });
  const wsModule = require.cache[require.resolve("ws")];
  const originalWs = wsModule.exports;
  wsModule.exports = class extends WebSocket {
    constructor(url, options) {
      assert.equal(new URL(url).searchParams.get("model"), "gpt-realtime-2.1-mini");
      super("ws://127.0.0.1:" + port, options);
    }
  };

  const photo = "data:image/png;base64,AAAA";
  const options = ["A woman is standing.", "A train is moving.", "Two men are waiting.", "A box is open."];
  const english = ["submit", "submits", "submitting", "submitted"];
  const general = ["North", "East", "South", "West"];
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const request = JSON.parse(init.body);
    const content = request.input[0].content;
    const prompt = content[0].text;
    calls.push(content);
    let result;
    if (prompt.startsWith("Independent TOEIC-style")) {
      result = { valid: true, evidence: "visible or written evidence", explanation_ja: "確認済み" };
    } else if (prompt.startsWith("You are a strict independent editor")) {
      result = { reviews: Array.from({ length: 4 }, (_, id) => ({
        id, valid: true, explanation_ja: "確認済み", translation_ja: "和訳",
      })) };
    } else if (prompt.includes("Part 1:")) {
      result = { questions: [{ question: "Which description is correct?", options, answer_index: 0 }] };
    } else if (prompt.includes("Part 5:")) {
      result = { questions: ["Employees must _____ forms today.", "Many teams _____ weekly reports.",
        "Please _____ your application.", "They will _____ the invoice."].map(question => ({
        question, options: english, answer_index: 0, translation_ja: "和訳", explanation_ja: "解説",
      })) };
    } else if (prompt.includes("Part 6:")) {
      result = { passage: "Room [1] _____ opens now. Room [2] _____ opens next. Room [3] _____ is closed. Room [4] _____ opens tomorrow.",
        questions: [1, 2, 3, 4].map(n => ({
          question: "Choose a word for [" + n + "].", options: general, answer_index: 1,
        })) };
    } else {
      throw new Error("Unexpected request");
    }
    return new Response(JSON.stringify({ status: "completed", output: [
      { content: [{ type: "output_text", text: JSON.stringify(result) }] },
    ] }));
  };

  const priorKey = process.env.OPENAI_API_KEY;
  const priorModel = process.env.TOEIC_MODEL;
  process.env.OPENAI_API_KEY = "local-test-key";
  delete process.env.TOEIC_MODEL;
  const app = require("../server");
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    global.fetch = realFetch;
    wsModule.exports = originalWs;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (priorModel === undefined) delete process.env.TOEIC_MODEL;
    else process.env.TOEIC_MODEL = priorModel;
    server.closeAllConnections?.();
    await Promise.all([
      new Promise(resolve => server.close(resolve)),
      new Promise(resolve => wss.close(resolve)),
    ]);
  });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (route, data) => realFetch(base + route, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });

  await t.test("speech keeps the route and sends WAV with matching MIME type", async () => {
    assert.equal((await post("/api/speech", { text: " " })).status, 400);
    const response = await post("/api/speech", { text: "They'll meet at 3:15 in room 204." });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^audio\/wav/);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString("ascii", 0, 4), "RIFF");
    assert.deepEqual(scripts, ["They'll meet at 3:15 in room 204."]);
  });
  await t.test("Part 1 sends the image for both generation and review and returns an audio script", async () => {
    const start = calls.length;
    const response = await post("/api/toeic", { part: 1, photo });
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const doc = await response.json();
    assert.equal(calls.length - start, 2);
    assert.ok(calls.slice(start).every(content => content[1]?.image_url === photo));
    assert.equal(doc.questions[0].options[doc.questions[0].answer_index], options[0]);
    assert.match(doc.audio_script, /^A\./);
    assert.match(doc.audio_script, /D\./);
  });
  await t.test("Part 5 retains the skill plan and independent review", async () => {
    const start = calls.length;
    const response = await post("/api/toeic", { part: 5 });
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const doc = await response.json();
    assert.equal(calls.length - start, 2);
    assert.equal(new Set(doc.part5_skills).size, 4);
    assert.ok(doc.questions.every(q => q.translation_ja === "和訳"));
  });
  await t.test("Part 6 reviews all four numbered blanks against the original passage", async () => {
    const start = calls.length;
    const response = await post("/api/toeic", { part: 6 });
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const doc = await response.json();
    assert.equal(calls.length - start, 5);
    assert.deepEqual(doc.questions.map(q => q.question.match(/\[(\d+)\]/)[1]), ["1", "2", "3", "4"]);
    assert.ok(doc.questions.every(q => q.explanation_ja === "確認済み"));
  });
});
