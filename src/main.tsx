import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { THEME_HINT_KEY } from "@/lib/theme-hint";
import "@/styles.css";

// Apply the last theme before the first frame so startup does not flash the other theme.
try {
  const hint = localStorage.getItem(THEME_HINT_KEY);
  const dark = hint ? hint === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
} catch {
  // Storage can be unavailable; bootstrap applies the saved theme moments later.
}

const root = document.getElementById("root");
if (!root) throw new Error("Pi Desktop root element is missing");

// The quick-entry window shares this bundle but loads only its own small view.
const quickEntry = isTauri() && getCurrentWindow().label === "quick-entry";

if (quickEntry) {
  document.documentElement.classList.add("quick-entry-window");
  void import("@/quick-entry").then(({ QuickEntry }) => {
    createRoot(root).render(
      <StrictMode>
        <QuickEntry />
      </StrictMode>,
    );
  });
} else {
  void import("@/app").then(({ default: App }) => {
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
}
