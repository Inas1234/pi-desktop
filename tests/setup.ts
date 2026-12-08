import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";

// Composer drafts and prompt history live in localStorage; isolate each test.
afterEach(() => localStorage.clear());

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
