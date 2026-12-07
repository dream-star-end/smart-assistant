import type { Dispatch, SetStateAction } from "react";

function isUpdater<T>(next: SetStateAction<T>): next is (prev: T) => T {
  return typeof next === "function";
}

export type OverlaySetterHook<S extends Record<string, unknown>, K extends keyof S> = (
  next: S[K],
  prev: S,
) => Partial<S> | undefined;

export type OverlaySetterHooks<S extends Record<string, unknown>> = {
  [K in keyof S]?: OverlaySetterHook<S, K>;
};

export type OverlaySetters<S extends Record<string, unknown>> = {
  [K in keyof S & string as `set${Capitalize<K>}`]: Dispatch<SetStateAction<S[K]>>;
};

export type OverlayStore<S extends Record<string, unknown>> = {
  getSnapshot: () => S;
  subscribe: (listener: () => void) => () => void;
  set: <K extends keyof S>(key: K, next: SetStateAction<S[K]>) => void;
  patch: (updater: Partial<S> | ((prev: S) => Partial<S>)) => void;
  setter: <K extends keyof S>(
    key: K,
    derive?: OverlaySetterHook<S, K>,
  ) => Dispatch<SetStateAction<S[K]>>;
};

export function createOverlayStore<S extends Record<string, unknown>>(
  initialState: S,
): OverlayStore<S> {
  let state = initialState;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const patch: OverlayStore<S>["patch"] = (updater) => {
    const partial = typeof updater === "function" ? updater(state) : updater;
    let changed = false;
    for (const key of Object.keys(partial) as Array<keyof S>) {
      if (!Object.is(state[key], partial[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    state = { ...state, ...partial };
    notify();
  };

  const set: OverlayStore<S>["set"] = (key, next) => {
    const value = isUpdater(next) ? next(state[key]) : next;
    if (Object.is(state[key], value)) return;
    state = { ...state, [key]: value };
    notify();
  };

  const setter: OverlayStore<S>["setter"] = (key, derive) => (next) => {
    const value = isUpdater(next) ? next(state[key]) : next;
    const extra = derive ? derive(value, state) : undefined;
    if (extra) {
      patch({ ...extra, [key]: value } as Partial<S>);
      return;
    }
    set(key, value);
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set,
    patch,
    setter,
  };
}

export function createOverlaySetters<S extends Record<string, unknown>>(
  store: OverlayStore<S>,
  hooks?: OverlaySetterHooks<S>,
): OverlaySetters<S> {
  const entries = (Object.keys(store.getSnapshot()) as Array<keyof S & string>).map((key) => [
    `set${key[0].toUpperCase()}${key.slice(1)}`,
    store.setter(key, hooks?.[key]),
  ]);
  return Object.fromEntries(entries) as OverlaySetters<S>;
}
