const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { createSpeechSynthesizer } = require("../lib/realtime-speech");

function fakeSocket(run) {
  return class extends EventEmitter {
    constructor(url, options) {
      super();
      assert.equal(url, "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini");
      assert.equal(options.headers.Authorization, "Bearer test-key");
      queueMicrotask(() => this.emit("open"));
    }
    send(payload, callback) {
      callback();
      const emit = (event) => this.emit("message", Buffer.from(JSON.stringify(event)));
      run(JSON.parse(payload), emit, this);
    }
    terminate() { this.emit("close"); }
  };
}

function synth(run, timeoutMs = 500) {
  return createSpeechSynthesizer({ apiKey: "test-key", WebSocket: fakeSocket(run), timeoutMs });
}

for (const script of [
  "Schedule",
  "They'll meet at 3:15 in room 204.",
  "A. A woman is standing. B. A man is sitting. C. A bus is stopped. D. A door is open.",
  "Hi, is the copier available?\nYes, but you’ll need to bring paper.",
]) {
  test("preserves speech input and returns playable PCM WAV: " + script.slice(0, 20), async () => {
    const wav = await synth((event, emit) => {
      assert.equal(event.type, "response.create");
      assert.equal(event.response.conversation, "none");
      assert.deepEqual(event.response.output_modalities, ["audio"]);
      assert.equal(event.response.input[0].content[0].text, script);
      assert.match(event.response.instructions, /verbatim/);
      assert.deepEqual(event.response.audio.output.format, { type: "audio/pcm", rate: 24000 });
      assert.equal(event.response.audio.output.voice, "alloy");
      emit({ type: "response.output_audio.delta", delta: "AQI=" });
      emit({ type: "response.output_audio.delta", delta: "AwQ=" });
      emit({ type: "response.done", response: { status: "completed" } });
    })(script);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(4), wav.length - 8);
    assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
    assert.equal(wav.readUInt16LE(20), 1);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 24000);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.readUInt32LE(40), 4);
    assert.deepEqual([...wav.subarray(44)], [1, 2, 3, 4]);
  });
}
test("rejects an incomplete response even if audio chunks arrived", async () => {
  await assert.rejects(synth((_, emit) => {
    emit({ type: "response.output_audio.delta", delta: "AQI=" });
    emit({ type: "response.done", response: { status: "incomplete" } });
  })("sample"), /incomplete/);
});
test("rejects a completed response with no audio", async () => {
  await assert.rejects(synth((_, emit) => {
    emit({ type: "response.done", response: { status: "completed" } });
  })("sample"), /Invalid PCM/);
});
test("rejects an upstream API error", async () => {
  await assert.rejects(synth((_, emit) => {
    emit({ type: "error", error: { code: "rate_limit_exceeded" } });
  })("sample"), /rate_limit_exceeded/);
});
test("times out rather than waiting indefinitely", async () => {
  await assert.rejects(synth(() => {}, 10)("sample"), { code: "SPEECH_TIMEOUT" });
});
test("aborts if the caller disconnects", async () => {
  const controller = new AbortController();
  const pending = synth(() => controller.abort())("sample", { signal: controller.signal });
  await assert.rejects(pending, /aborted/);
});
