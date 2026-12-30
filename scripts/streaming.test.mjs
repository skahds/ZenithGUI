import { test } from "node:test";
import assert from "node:assert/strict";
import { appendMessageDelta, finishMessage } from "../src/hooks/useStreamingDeltas.ts";

test("stop and steer finish tools even after the final text event", () => {
  const previous = { status: "error", output: "failed" };
  const reply = {
    isStreaming: false, completedAt: 42,
    toolCalls: [previous, { status: "running" }, { status: "running", output: "partial" }],
  };
  for (const reason of ["(cancelled)", "(steered)"]) {
    const result = finishMessage(reply, 50, reason);
    assert.equal(result.completedAt, 42);
    assert.equal(result.toolCalls[0], previous);
    assert.deepEqual(result.toolCalls[1], { status: "done", output: reason });
    assert.equal(result.toolCalls[2].output, "partial");
    assert.equal(finishMessage(result, 51), result);
  }
  assert.equal(reply.toolCalls[1].status, "running");
});

test("finishing a streamed reply preserves its last chunk and thinking", () => {
  const reply = appendMessageDelta({ content: "", isStreaming: true }, "thinking", "plan");
  const result = finishMessage(appendMessageDelta(reply, "text", "final"), 50);
  assert.equal(result.content, "final");
  assert.equal(result.thinking, "plan");
  assert.equal(result.completedAt, 50);
  assert.equal(result.isStreaming, false);
});
