import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";

// Composer drafts and prompt history live in localStorage; isolate each test.
// Node-environment suites have no localStorage.
afterEach(() => {
  if (typeof localStorage !== "undefined") localStorage.clear();
});

// Node-environment suites (such as the Pi extension tests) have no window.
if (typeof window !== "undefined") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}
