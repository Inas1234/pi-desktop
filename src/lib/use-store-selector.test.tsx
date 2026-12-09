import { act, render } from "@testing-library/react";

import { recordOfShallowEqual, useStoreSelector } from "@/lib/use-store-selector";

function createStore<S>(initial: S) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: S) {
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("useStoreSelector", () => {
  it("re-renders only when the selected slice changes", () => {
    const store = createStore({ title: "a", streamed: "" });
    let renders = 0;
    function Title() {
      renders += 1;
      return <span>{useStoreSelector(store.subscribe, store.getSnapshot, (s) => s.title)}</span>;
    }
    const view = render(<Title />);
    const initial = renders;

    act(() => store.set({ ...store.getSnapshot(), streamed: "token" }));
    expect(renders).toBe(initial);

    act(() => store.set({ ...store.getSnapshot(), title: "b" }));
    expect(renders).toBe(initial + 1);
    expect(view.container.textContent).toBe("b");
  });

  it("keeps a derived record stable with a structural equality check", () => {
    const store = createStore({ runtimes: { p: { busy: false, text: "" } } });
    let renders = 0;
    function Busy() {
      renders += 1;
      const busy = useStoreSelector(
        store.subscribe,
        store.getSnapshot,
        (s) =>
          Object.fromEntries(
            Object.entries(s.runtimes).map(([id, runtime]) => [id, { busy: runtime.busy }]),
          ),
        recordOfShallowEqual,
      );
      return <span>{String(busy.p.busy)}</span>;
    }
    const view = render(<Busy />);
    const initial = renders;

    act(() => store.set({ runtimes: { p: { busy: false, text: "streamed" } } }));
    expect(renders).toBe(initial);

    act(() => store.set({ runtimes: { p: { busy: true, text: "streamed" } } }));
    expect(view.container.textContent).toBe("true");
  });
});
