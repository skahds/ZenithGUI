import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => server.close());
const { VoiceRecorder, buildWhisperContextPrompt } = await server.ssrLoadModule("/src/whisper.ts");

test("vocabulary includes attached files and recent draft identifiers", () => {
  const prompt = buildWhisperContextPrompt(
    [{ content: "Check main.rs" }], "MyProject", "change parseArgs", ["index.ts"]
  );
  for (const term of ["MyProject", "index.ts", "parseArgs", "main.rs"]) {
    assert.ok(prompt.includes(term));
  }
});

test("silence skips previews, pauses reset the window, and final audio stays intact", async () => {
  const processor = { connect() {}, disconnect() {} };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
  });
  globalThis.window = {
    AudioContext: class {
      sampleRate = 16000;
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() { return processor; }
      async close() {}
    },
  };
  try {
    const recorder = new VoiceRecorder();
    await recorder.start();
    function feed(blocks, level) {
      for (let i = 0; i < blocks; i++) {
        processor.onaudioprocess({
          inputBuffer: { getChannelData: () => new Float32Array(1600).fill(level) },
        });
      }
    }
    feed(10, 0.001);
    assert.equal(recorder.takePreview(), null);
    feed(60, 0.05);
    assert.equal(atob(recorder.takePreview()).length, 44 + 5 * 32000);
    feed(10, 0);
    assert.equal(recorder.takePreview(), null);
    feed(7, 0.05);
    assert.equal(atob(recorder.takePreview()).length, 44 + 32000);
    assert.equal(atob(await recorder.stop()).length, 44 + 87 * 3200);
  } finally {
    for (const key of ["navigator", "window"]) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else delete globalThis[key];
    }
  }
});
