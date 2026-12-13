/**
 * Bounded-depth structural equality for plain JSON-like data (objects, arrays, primitives).
 *
 * Conservative by design: anything deeper than `depth`, class instances, Maps, Sets, or
 * functions only compare equal when they are the exact same reference, so a `true` result
 * always means the two values render identically.
 */
export function structurallyEqual(a: unknown, b: unknown, depth = 4): boolean {
  if (a === b) return true;
  if (depth <= 0) return false;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  if (aIsArray) {
    const x = a as readonly unknown[];
    const y = b as readonly unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) {
      if (!structurallyEqual(x[i], y[i], depth - 1)) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  if (protoA !== Object.getPrototypeOf(b)) return false;
  if (protoA !== Object.prototype && protoA !== null) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  if (keysA.length !== Object.keys(recB).length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, k)) return false;
    if (!structurallyEqual(recA[k], recB[k], depth - 1)) return false;
  }
  return true;
}

/**
 * Structural sharing for keyed render lists (chat feed blocks, etc.): every item in `next`
 * that is structurally identical to the previous item with the same `key` is replaced by the
 * previous object reference, so `React.memo` rows skip re-rendering unchanged history while
 * only the streaming tail re-renders. Returns `prev` itself when nothing changed at all.
 */
export function reuseStableKeyedItems<T extends { key: string }>(
  prev: readonly T[],
  next: readonly T[],
  depth = 4,
): readonly T[] {
  if (prev.length === 0) return next;
  const prevByKey = new Map<string, T>();
  for (const item of prev) prevByKey.set(item.key, item);
  let changed = prev.length !== next.length;
  const out = next.map((item, idx) => {
    const old = prevByKey.get(item.key);
    if (old !== undefined && structurallyEqual(old, item, depth)) {
      if (prev[idx] !== old) changed = true;
      return old;
    }
    changed = true;
    return item;
  });
  return changed ? out : prev;
}
