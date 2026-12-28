// Uses Node's built-in TypeScript stripping. No CLI authentication or network access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { effortIndex, fetchKenariModels, kenariModel, modelEffort } from "../src/modelUtils.ts";
import {
  discussionPrompt, discussorTabId, executionPrompt, parseDecision, recentDialogue,
  preferredDiscussor, saveDiscussor,
} from "../src/delegation.ts";
import { extractFileTouches, collectTabFileTouches, findPeerCollision } from "../src/sessionAwareness.ts";
import { mergeDesktopTabsFromMobile, mergeAuthoritativeState } from "../src/utils/stateMerge.ts";

test("untouched and changed role sliders send the displayed effort independently", () => {
  const flash = kenariModel("deepseek-v4-1-flash-1214");
  const codex = { id: "astra", label: "Astra", efforts: ["low", "medium", "high", "xhigh"] };
  const models = [flash, codex];
  assert.deepEqual(flash.efforts, ["off", "low", "high", "max"]);
  assert.equal(modelEffort(models, flash.id), "high");
  assert.equal(modelEffort(models, codex.id), "medium");
  assert.equal(modelEffort(models, flash.id, "off"), "off");
  assert.equal(modelEffort(models, codex.id, "XHigh"), "xhigh");
  for (const model of models) {
    for (const selected of [undefined, "stale", ...model.efforts]) {
      assert.equal(modelEffort(models, model.id, selected), model.efforts[effortIndex(model.efforts, selected)]);
    }
  }
  assert.equal(modelEffort([kenariModel("other")], "other", "high"), undefined);
});

test("Kenari exposes Flash effort options online and offline", async t => {
  const id = "deepseek-v4-1-flash-1214";
  const request = t.mock.method(globalThis, "fetch", async () => ({
    ok: true, json: async () => ({ data: [{ id, name: "Flash" }, { id: "other" }] }),
  }));
  const online = await fetchKenariModels();
  assert.deepEqual(online[0], kenariModel(id, "Flash"));
  assert.equal(online[1].efforts, undefined);
  request.mock.mockImplementation(async () => { throw new Error("offline"); });
  const offline = await fetchKenariModels();
  assert.deepEqual(offline[0].efforts, online[0].efforts);
  assert.equal(offline[1].efforts, undefined);
});

const message = "Yes, do that.\nKeep the quota visible.";
const decision = {
  action: "execute", reply: "I'll hand it over.", intent: "Simplify toolbar",
  requirements: ["Keep quota"], constraints: [], assumptions: [], acceptanceCriteria: [], context: "UI",
};
const raw = JSON.stringify({ ...decision, originalMessage: "Override", approvalMode: "bypass", sessionId: "other" });

test("handoff preserves the actual request and drops model-supplied configuration", () => {
  const result = parseDecision(raw, message, "auto");
  assert.deepEqual(result, { ...decision, originalMessage: message });
  assert.ok(executionPrompt(result).includes(JSON.stringify(message)));
  assert.notEqual(discussorTabId("one"), "one");
  assert.notEqual(discussorTabId("one"), discussorTabId("two"));
});

test("read-only and discussion overrides cannot be promoted by the model", () => {
  assert.throws(() => parseDecision(raw, message, "discuss"), /blocked/);
  const result = parseDecision(raw, message, "investigate");
  assert.equal(result.action, "investigate");
  assert.match(executionPrompt(result), /Read-only/);
  for (const action of ["clarify", "discuss"]) {
    const wrapped = "```json\n" + JSON.stringify({ ...decision, action }) + "\n```";
    assert.equal(parseDecision(wrapped, message, "discuss").action, action);
  }
});

test("partial, malformed or speculative replies never launch an executor", () => {
  for (const value of ["", "null", "{}", "My example: " + raw, raw.slice(0, -1),
    JSON.stringify({ ...decision, action: "run" }), JSON.stringify({ ...decision, assumptions: [3] })]) {
    assert.throws(() => parseDecision(value, message, "auto"), /invalid decision/);
  }
});

test("discussor sees executor results without internal tool data", () => {
  const tab = { messages: [
    {role:"user", content:"Old request"},
    {role:"assistant", agentRole:"executor", content:"Tested successfully", toolCalls:[{output:"PRIVATE"}]},
    {role:"assistant", content:"Incomplete", isStreaming:true},
  ] };
  assert.equal(recentDialogue(tab).at(-1).role, "executor");
  const prompt = discussionPrompt(tab, message, "auto");
  assert.match(prompt, /Tested successfully/);
  assert.doesNotMatch(prompt, /PRIVATE|Incomplete/);
});

test("remembered selections do not carry CLI sessions or usage to another project", () => {
  const storage = new Map();
  globalThis.localStorage = { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v) };
  const picker = { harness:"dsh", model:"deepseek", effort:"high" };
  saveDiscussor({ ...picker, cliSessionId:"secret", usage:{inputTokens:42} });
  assert.deepEqual(preferredDiscussor({harness:"codex"}), picker);
  delete globalThis.localStorage;
});

test("all paths in a Codex change participate in collision detection", () => {
  const project = {id:"p", path:"D:/repo"};
  const input = { changes:[{path:"D:\\repo\\src\\a.ts"},{path:"src/b.ts"},{}] };
  const tab = { id:"peer", projectId:"p", decoration:{color:"red"}, status:"running",
    messages:[{createdAt:Date.now(),toolCalls:[{name:"FileChange", input}]}] };
  assert.deepEqual([...collectTabFileTouches(tab, project.path).keys()], ["src/a.ts","src/b.ts"]);
  assert.equal(findPeerCollision("me", "src/B.ts", "write", [tab], project).otherTabId, "peer");
  assert.deepEqual(extractFileTouches("Read", {file_path:"src/c.ts"}, project.path),
    [{relPath:"src/c.ts",mode:"read"}]);
});

test("stale phone snapshots cannot move a session across providers or folders", () => {
  const current = {id:"one", projectId:"A", harness:"codex", cliSessionId:"current", messages:[]};
  for (const change of [{projectId:"B"}, {harness:"claude"}]) {
    const stale = {...current, ...change, cliSessionId:"stale", updatedAt:999};
    assert.equal(mergeDesktopTabsFromMobile([current], [stale], null).tabs[0], current);
    assert.equal(mergeAuthoritativeState({tabs:[stale]}, {tabs:[current]}).tabs[0], current);
  }
});
