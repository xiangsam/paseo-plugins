export interface TimelineCursor {
  epoch: string;
  seq: number;
}

export interface TimelineEntryLike {
  seqStart: number;
  seqEnd: number;
}

export interface TimelinePaginationMeta {
  epoch: string | null;
  hasOlder: boolean;
  oldestCursor: TimelineCursor | null;
  loadedOlderCount: number;
}

export const EMPTY_TIMELINE_PAGINATION: TimelinePaginationMeta = {
  epoch: null,
  hasOlder: false,
  oldestCursor: null,
  loadedOlderCount: 0,
};

export interface TimelinePageLike<T extends TimelineEntryLike> {
  entries: T[];
  epoch?: string | null;
  reset?: boolean;
  staleCursor?: boolean;
  hasOlder?: boolean;
  startCursor?: TimelineCursor | null;
}

function resolveCursor<T extends TimelineEntryLike>(
  page: TimelinePageLike<T>,
  entries: readonly T[],
): TimelineCursor | null {
  if (page.startCursor && typeof page.startCursor.seq === "number" && page.startCursor.epoch) {
    return page.startCursor;
  }
  const first = entries[0];
  if (first && page.epoch) {
    return { epoch: page.epoch, seq: first.seqStart };
  }
  return null;
}

/**
 * Merges a fresh `direction: "tail"` page into an already-loaded timeline without wiping out
 * earlier history pages the user explicitly loaded via `direction: "before"`.
 *
 * - Same epoch + overlapping tail: preserves every previously loaded entry strictly older
 *   than `tail[0].seqStart` and retains the older `hasOlder`/`oldestCursor` metadata.
 * - Epoch change, explicit `reset`, or non-overlapping seq gap with `page.hasOlder`: resets
 *   cleanly to the fresh tail so there is never a silent missing hole in the middle.
 */
export function mergeTimelineTailPage<T extends TimelineEntryLike>(
  prevEntries: readonly T[],
  prevMeta: TimelinePaginationMeta,
  page: TimelinePageLike<T>,
  stabilize: (prev: readonly T[], next: T[]) => T[],
): { entries: T[]; meta: TimelinePaginationMeta } {
  const tailEntries = page.entries ?? [];
  const pageEpoch = page.epoch ?? prevMeta.epoch ?? null;
  const pageCursor = resolveCursor(page, tailEntries);
  const pageHasOlder = Boolean(page.hasOlder && pageCursor);

  const epochChanged = Boolean(prevMeta.epoch && pageEpoch && prevMeta.epoch !== pageEpoch);
  const shouldReset = Boolean(page.reset || epochChanged || prevEntries.length === 0);

  if (shouldReset || tailEntries.length === 0) {
    const nextEntries = stabilize(prevEntries, tailEntries);
    return {
      entries: nextEntries,
      meta: {
        epoch: pageEpoch,
        hasOlder: pageHasOlder,
        oldestCursor: pageCursor,
        loadedOlderCount: 0,
      },
    };
  }

  const tailFirstSeq = tailEntries[0]!.seqStart;
  const prevLastEnd = prevEntries[prevEntries.length - 1]!.seqEnd;

  // If >1 page of entries happened while disconnected so the tail no longer overlaps the
  // previously loaded window, reset to the fresh tail instead of leaving an unrecoverable gap.
  if (pageHasOlder && tailFirstSeq > prevLastEnd) {
    const nextEntries = stabilize(prevEntries, tailEntries);
    return {
      entries: nextEntries,
      meta: {
        epoch: pageEpoch,
        hasOlder: pageHasOlder,
        oldestCursor: pageCursor,
        loadedOlderCount: 0,
      },
    };
  }

  // Keep every already-loaded entry strictly older than the fresh tail window.
  const preservedOlder = prevEntries.filter(
    (entry) => entry.seqStart < tailFirstSeq && entry.seqEnd < tailFirstSeq,
  );

  if (preservedOlder.length === 0) {
    const nextEntries = stabilize(prevEntries, tailEntries);
    return {
      entries: nextEntries,
      meta: {
        epoch: pageEpoch,
        hasOlder: pageHasOlder,
        oldestCursor: pageCursor,
        loadedOlderCount: 0,
      },
    };
  }

  const combined = [...preservedOlder, ...tailEntries];
  const nextEntries = stabilize(prevEntries, combined);
  const keptCursor =
    prevMeta.oldestCursor ??
    (nextEntries[0] && pageEpoch ? { epoch: pageEpoch, seq: nextEntries[0].seqStart } : null);

  return {
    entries: nextEntries,
    meta: {
      epoch: pageEpoch,
      hasOlder: Boolean(prevMeta.hasOlder && keptCursor),
      oldestCursor: keptCursor,
      loadedOlderCount: prevMeta.loadedOlderCount,
    },
  };
}

/**
 * Prepends an older `direction: "before"` page onto an existing timeline window while
 * deduplicating overlapping sequence ranges and preserving existing object references.
 */
export function prependTimelineOlderPage<T extends TimelineEntryLike>(
  prevEntries: readonly T[],
  prevMeta: TimelinePaginationMeta,
  page: TimelinePageLike<T>,
  stabilize: (prev: readonly T[], next: T[]) => T[],
): {
  entries: T[];
  meta: TimelinePaginationMeta;
  addedCount: number;
  stale: boolean;
} {
  const pageEpoch = page.epoch ?? prevMeta.epoch ?? null;
  const epochChanged = Boolean(prevMeta.epoch && pageEpoch && prevMeta.epoch !== pageEpoch);
  if (page.staleCursor || page.reset || epochChanged) {
    return {
      entries: [...prevEntries],
      meta: prevMeta,
      addedCount: 0,
      stale: true,
    };
  }

  const rawOlder = page.entries ?? [];
  const existingFirstSeq = prevEntries[0]?.seqStart ?? Number.POSITIVE_INFINITY;
  const seenSeqStarts = new Set<number>(prevEntries.map((e) => e.seqStart));
  const strictlyOlder: T[] = [];
  for (const entry of rawOlder) {
    if (seenSeqStarts.has(entry.seqStart)) continue;
    if (entry.seqStart >= existingFirstSeq) continue;
    seenSeqStarts.add(entry.seqStart);
    strictlyOlder.push(entry);
  }
  strictlyOlder.sort((a, b) => a.seqStart - b.seqStart);

  if (strictlyOlder.length === 0) {
    return {
      entries: [...prevEntries],
      meta: {
        epoch: pageEpoch,
        hasOlder: false,
        oldestCursor: prevMeta.oldestCursor,
        loadedOlderCount: prevMeta.loadedOlderCount,
      },
      addedCount: 0,
      stale: false,
    };
  }

  const combined = [...strictlyOlder, ...prevEntries];
  const nextEntries = stabilize(prevEntries, combined);
  const nextCursor = resolveCursor(page, nextEntries);
  const nextHasOlder = Boolean(page.hasOlder && nextCursor);

  return {
    entries: nextEntries,
    meta: {
      epoch: pageEpoch,
      hasOlder: nextHasOlder,
      oldestCursor: nextCursor,
      loadedOlderCount: prevMeta.loadedOlderCount + strictlyOlder.length,
    },
    addedCount: strictlyOlder.length,
    stale: false,
  };
}
