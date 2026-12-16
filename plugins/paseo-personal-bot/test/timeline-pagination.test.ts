import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMPTY_TIMELINE_PAGINATION,
  mergeTimelineTailPage,
  prependTimelineOlderPage,
} from "../shared/timeline-pagination";

interface FakeEntry {
  seqStart: number;
  seqEnd: number;
  text: string;
}

function fakeStabilize(prev: readonly FakeEntry[], next: FakeEntry[]): FakeEntry[] {
  const bySeq = new Map<number, FakeEntry>();
  for (const e of prev) bySeq.set(e.seqStart, e);
  return next.map((e) => {
    const existing = bySeq.get(e.seqStart);
    return existing && existing.seqEnd === e.seqEnd && existing.text === e.text ? existing : e;
  });
}

describe("Timeline History Pagination", () => {
  it("loads initial tail, prepends older pages, and preserves older history across live tail refreshes", () => {
    const initial = mergeTimelineTailPage<FakeEntry>(
      [],
      EMPTY_TIMELINE_PAGINATION,
      {
        epoch: "ep-1",
        hasOlder: true,
        startCursor: { epoch: "ep-1", seq: 100 },
        entries: [
          { seqStart: 100, seqEnd: 101, text: "turn 10" },
          { seqStart: 105, seqEnd: 106, text: "turn 11" },
        ],
      },
      fakeStabilize,
    );
    assert.equal(initial.entries.length, 2);
    assert.equal(initial.meta.hasOlder, true);
    assert.deepEqual(initial.meta.oldestCursor, { epoch: "ep-1", seq: 100 });
    assert.equal(initial.meta.loadedOlderCount, 0);

    const existingTurn10 = initial.entries[0]!;

    // Prepend older page (including an overlapping seq 100 entry that must be deduplicated)
    const older = prependTimelineOlderPage<FakeEntry>(
      initial.entries,
      initial.meta,
      {
        epoch: "ep-1",
        hasOlder: true,
        startCursor: { epoch: "ep-1", seq: 40 },
        entries: [
          { seqStart: 40, seqEnd: 41, text: "turn 4" },
          { seqStart: 70, seqEnd: 72, text: "turn 7" },
          { seqStart: 100, seqEnd: 101, text: "turn 10" },
        ],
      },
      fakeStabilize,
    );
    assert.equal(older.stale, false);
    assert.equal(older.addedCount, 2);
    assert.deepEqual(
      older.entries.map((e) => e.seqStart),
      [40, 70, 100, 105],
    );
    assert.equal(older.entries[2], existingTurn10, "existing entry reference must stay stable");
    assert.deepEqual(older.meta.oldestCursor, { epoch: "ep-1", seq: 40 });
    assert.equal(older.meta.hasOlder, true);
    assert.equal(older.meta.loadedOlderCount, 2);

    const existingTurn4 = older.entries[0]!;

    // Live streaming tail refresh arrives with seq 105..112 -> must NOT wipe seq 40, 70, 100!
    const afterStream = mergeTimelineTailPage<FakeEntry>(
      older.entries,
      older.meta,
      {
        epoch: "ep-1",
        hasOlder: true,
        startCursor: { epoch: "ep-1", seq: 105 },
        entries: [
          { seqStart: 105, seqEnd: 106, text: "turn 11" },
          { seqStart: 110, seqEnd: 112, text: "turn 12 streaming" },
        ],
      },
      fakeStabilize,
    );
    assert.deepEqual(
      afterStream.entries.map((e) => e.seqStart),
      [40, 70, 100, 105, 110],
    );
    assert.equal(afterStream.entries[0], existingTurn4, "older history reference stays intact");
    assert.deepEqual(afterStream.meta.oldestCursor, { epoch: "ep-1", seq: 40 });
    assert.equal(afterStream.meta.hasOlder, true);
    assert.equal(afterStream.meta.loadedOlderCount, 2);
  });

  it("resets cleanly on epoch change, explicit reset, or non-overlapping seq gap", () => {
    const baseEntries: FakeEntry[] = [
      { seqStart: 20, seqEnd: 21, text: "old" },
      { seqStart: 50, seqEnd: 51, text: "mid" },
    ];
    const baseMeta = {
      epoch: "ep-1",
      hasOlder: true,
      oldestCursor: { epoch: "ep-1", seq: 20 },
      loadedOlderCount: 1,
    };

    // Epoch changed (e.g. session compacted/rewritten)
    const epochReset = mergeTimelineTailPage<FakeEntry>(
      baseEntries,
      baseMeta,
      {
        epoch: "ep-2",
        hasOlder: false,
        startCursor: { epoch: "ep-2", seq: 1 },
        entries: [{ seqStart: 1, seqEnd: 2, text: "fresh epoch" }],
      },
      fakeStabilize,
    );
    assert.deepEqual(
      epochReset.entries.map((e) => e.text),
      ["fresh epoch"],
    );
    assert.equal(epochReset.meta.epoch, "ep-2");
    assert.equal(epochReset.meta.hasOlder, false);
    assert.equal(epochReset.meta.loadedOlderCount, 0);

    // Non-overlapping reconnect gap with hasOlder: true resets cleanly instead of leaving a middle hole
    const gapReset = mergeTimelineTailPage<FakeEntry>(
      baseEntries,
      baseMeta,
      {
        epoch: "ep-1",
        hasOlder: true,
        startCursor: { epoch: "ep-1", seq: 200 },
        entries: [{ seqStart: 200, seqEnd: 205, text: "much newer" }],
      },
      fakeStabilize,
    );
    assert.deepEqual(
      gapReset.entries.map((e) => e.seqStart),
      [200],
    );
    assert.deepEqual(gapReset.meta.oldestCursor, { epoch: "ep-1", seq: 200 });
    assert.equal(gapReset.meta.loadedOlderCount, 0);
  });

  it("handles staleCursor and empty before-pages safely without infinite loops", () => {
    const baseEntries: FakeEntry[] = [{ seqStart: 50, seqEnd: 51, text: "turn 5" }];
    const baseMeta = {
      epoch: "ep-1",
      hasOlder: true,
      oldestCursor: { epoch: "ep-1", seq: 50 },
      loadedOlderCount: 0,
    };

    const stale = prependTimelineOlderPage<FakeEntry>(
      baseEntries,
      baseMeta,
      {
        epoch: "ep-1",
        staleCursor: true,
        hasOlder: true,
        startCursor: null,
        entries: [],
      },
      fakeStabilize,
    );
    assert.equal(stale.stale, true);
    assert.equal(stale.addedCount, 0);
    assert.equal(stale.entries.length, 1);

    const empty = prependTimelineOlderPage<FakeEntry>(
      baseEntries,
      baseMeta,
      {
        epoch: "ep-1",
        hasOlder: true,
        startCursor: null,
        entries: [],
      },
      fakeStabilize,
    );
    assert.equal(empty.stale, false);
    assert.equal(empty.addedCount, 0);
    assert.equal(empty.meta.hasOlder, false, "empty before-page must stop further pagination");
  });
});
