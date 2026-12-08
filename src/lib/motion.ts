/** Width of the centred transcript column; mirrors `--column-width` in styles.css. */
const COLUMN_WIDTH = 800;
const COLUMN_MIN_GUTTER = 24;

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function motionToken(name: string, fallback: number): number {
  const value = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue(name),
  );
  return Number.isFinite(value) ? value : fallback;
}

function columnInset(width: number): number {
  return Math.max(COLUMN_MIN_GUTTER, (width - COLUMN_WIDTH) / 2);
}

/**
 * The sidebar leaves and re-enters the flow in a single layout pass (see `.sidebar` in
 * styles.css). This plays the matching one-shot compositor slide on the workspace so the
 * transcript column glides to its new position instead of jumping. Call after the commit
 * that toggled the sidebar.
 */
export function glideWorkspace(workspace: HTMLElement | null, opened: boolean): void {
  if (!workspace || typeof workspace.animate !== "function" || prefersReducedMotion()) return;
  const sidebar = workspace.parentElement?.querySelector<HTMLElement>(".sidebar");
  if (!sidebar || getComputedStyle(sidebar).position === "absolute") return;
  const shift = sidebar.offsetWidth;
  const width = workspace.clientWidth;
  if (!shift || !width) return;
  const before = opened ? width + shift : width - shift;
  const delta = (opened ? -shift : shift) + columnInset(before) - columnInset(width);
  if (Math.abs(delta) < 1) return;
  workspace.animate([{ transform: `translateX(${delta}px)` }, { transform: "translateX(0)" }], {
    duration: motionToken("--motion-panel", 220),
    easing: "cubic-bezier(0.2, 0, 0, 1)",
  });
}
