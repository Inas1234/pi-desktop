import { useRef, useSyncExternalStore } from "react";

interface SelectionCache<S, T> {
  snapshot: S;
  selector: (snapshot: S) => T;
  value: T;
}

/**
 * Subscribes a component to one slice of an external store. The component re-renders only when
 * the selected value changes (by `isEqual`, default `Object.is`), not on every store publish. Selectors that build a
 * new object or array still work: they re-render on each publish, never loop.
 */
export function useStoreSelector<S, T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => S,
  selector: (snapshot: S) => T,
  isEqual: (previous: T, next: T) => boolean = Object.is,
): T {
  const cache = useRef<SelectionCache<S, T> | null>(null);
  const select = () => {
    const snapshot = getSnapshot();
    const cached = cache.current;
    if (cached && cached.snapshot === snapshot && cached.selector === selector) {
      return cached.value;
    }
    const value = selector(snapshot);
    if (cached && isEqual(cached.value, value)) {
      cached.snapshot = snapshot;
      cached.selector = selector;
      return cached.value;
    }
    cache.current = { snapshot, selector, value };
    return value;
  };
  return useSyncExternalStore(subscribe, select, select);
}

/** Equal when both objects have the same keys holding `Object.is`-equal values. */
export function shallowEqual<T>(previous: T, next: T): boolean {
  if (Object.is(previous, next)) return true;
  if (typeof previous !== "object" || typeof next !== "object" || !previous || !next) {
    return false;
  }
  const left = previous as Record<string, unknown>;
  const right = next as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.hasOwn(right, key) && Object.is(left[key], right[key]));
}

/** Equal when both records have the same keys holding shallow-equal values. */
export function recordOfShallowEqual<T>(
  previous: Record<string, T>,
  next: Record<string, T>,
): boolean {
  if (Object.is(previous, next)) return true;
  const keys = Object.keys(previous);
  if (keys.length !== Object.keys(next).length) return false;
  return keys.every((key) => Object.hasOwn(next, key) && shallowEqual(previous[key], next[key]));
}
