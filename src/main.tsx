import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@/styles.css";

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
