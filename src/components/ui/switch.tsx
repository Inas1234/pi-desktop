import type { ButtonHTMLAttributes } from "react";

import { cn } from "@/lib/utils";

/** An on/off control. Give it `aria-label` or `aria-labelledby` naming the setting. */
export function Switch({
  checked,
  onCheckedChange,
  className,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "role" | "type"> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-on={checked}
      className={cn("switch", className)}
      onClick={() => onCheckedChange(!checked)}
      {...props}
    >
      <span />
    </button>
  );
}
