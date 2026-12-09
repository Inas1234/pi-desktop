import { type ReactNode, useState } from "react";

/**
 * Keeps a conditionally mounted dialog alive just long enough to play its CSS exit
 * animation, then unmounts it so no hidden dialog stays subscribed to the store.
 *
 * The child must forward its own `open` state to the Radix primitive; Radix marks the
 * closing nodes with `data-state="closed"` and this wrapper releases the subtree when
 * that exit animation ends. React delivers the event here through the dialog portal.
 */
export function ExitPresence({ open, children }: { open: boolean; children: ReactNode }) {
  const [wasOpen, setWasOpen] = useState(open);
  const [lingering, setLingering] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    setLingering(!open);
  }
  if (!open && !lingering) return null;
  return (
    <div
      style={{ display: "contents" }}
      onAnimationEnd={(event) => {
        const target = event.target;
        if (!open && target instanceof HTMLElement && target.dataset.state === "closed") {
          setLingering(false);
        }
      }}
    >
      {children}
    </div>
  );
}
