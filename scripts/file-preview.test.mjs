import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => server.close());
const { renderInline } = await server.ssrLoadModule("/src/components/MarkdownRenderer.tsx");

function clickPaths(text, markdown = true) {
  const targets = [];
  const nodes = renderInline(text, target => targets.push(target), markdown);
  for (const node of nodes) {
    if (node.type === "button") node.props.onClick();
  }
  return targets;
}

test("quoted error paths open the same video with either slash or both", () => {
  const path = "D:/code/love2d/aislop/takes/lane.mp4";
  for (const label of [path, path.replaceAll("/", "\\"), String.raw`D:\code\love2d\aislop\takes/lane.mp4`]) {
    for (const markdown of [true, false]) {
      const targets = clickPaths(`'${label}': The file is locked`, markdown);
      assert.deepEqual(targets.map(t => t.path), [path]);
    }
  }
});

test("preserves line ranges, quoted spaces and Markdown links", () => {
  const [source, video] = clickPaths('See src\\app.ts:12-16, then "D:/my takes\\lane.mp4".');
  assert.deepEqual(source, { path: "src/app.ts", lineStart: 12, lineEnd: 16 });
  assert.equal(video.path, "D:/my takes/lane.mp4");
  assert.equal(clickPaths("[src/app.ts](src\\app.ts#L9)")[0].lineStart, 9);
  assert.equal(clickPaths("`src\\app.ts`")[0].path, "src/app.ts");
});

test("web URLs and ordinary prose stay out of file previews", () => {
  for (const markdown of [true, false]) {
    assert.deepEqual(clickPaths("Visit https://example.com/a.mp4 and/or read this.", markdown), []);
  }
});
