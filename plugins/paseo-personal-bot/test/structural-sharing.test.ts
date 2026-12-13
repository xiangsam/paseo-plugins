import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildChatFeedBlocks } from "../shared/activity-summary";
import { reuseStableKeyedItems, structurallyEqual } from "../shared/structural-sharing";

describe("Structural sharing for long-context chat feeds", () => {
  it("compares plain data structurally and stays conservative beyond depth", () => {
    assert.equal(structurallyEqual({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] }), true);
    assert.equal(structurallyEqual({ a: [1, { b: "x" }] }, { a: [1, { b: "y" }] }), false);
    assert.equal(structurallyEqual({ a: 1 }, { a: 1, b: undefined }), false);
    assert.equal(structurallyEqual([1, 2], { 0: 1, 1: 2 }), false);
    assert.equal(structurallyEqual(new Map(), new Map()), false);
    const shared = { deep: { deeper: { deepest: 1 } } };
    assert.equal(structurallyEqual({ x: shared }, { x: shared }, 1), true);
    assert.equal(
      structurallyEqual({ x: { deep: { deeper: 1 } } }, { x: { deep: { deeper: 1 } } }, 2),
      false,
    );
  });

  it("reuses every unchanged historical block reference while only the streaming tail changes", () => {
    const history = Array.from({ length: 600 }, (_, i) => [
      { seqStart: i * 4, item: { type: "user_message", text: `question ${i}` } },
      { seqStart: i * 4 + 1, item: { type: "reasoning", text: `thinking ${i}` } },
      {
        seqStart: i * 4 + 2,
        item: { type: "tool_call", name: "shell", status: "completed", detail: { type: "shell" } },
      },
      { seqStart: i * 4 + 3, item: { type: "assistant_message", text: `answer ${i}` } },
    ]).flat();
    const tail = { seqStart: 99_999, item: { type: "assistant_message", text: "stream" } };

    const first = buildChatFeedBlocks([...history, tail]);
    const second = buildChatFeedBlocks([
      ...history,
      { ...tail, item: { ...tail.item, text: "streaming more" } },
    ]);
    const stable = reuseStableKeyedItems(first, second);

    assert.notEqual(stable, first);
    assert.equal(stable.length, first.length);
    for (let i = 0; i < stable.length - 1; i++) {
      assert.equal(stable[i], first[i], `block ${i} should keep its prior reference`);
    }
    assert.notEqual(stable[stable.length - 1], first[first.length - 1]);

    // Identical recompute (e.g. a 12s hub poll) returns the previous array itself.
    const third = buildChatFeedBlocks([
      ...history,
      { ...tail, item: { ...tail.item, text: "streaming more" } },
    ]);
    assert.equal(reuseStableKeyedItems(stable, third), stable);
  });
});
