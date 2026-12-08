import { describe, expect, it } from "vitest";

import {
  activeMention,
  appendMentions,
  applyMention,
  formatMention,
  isImagePath,
} from "@/lib/mentions";

describe("file mentions", () => {
  it("detects the mention under the caret only at a word boundary", () => {
    expect(activeMention("look at @src/ap", 15)).toEqual({ start: 8, end: 15, query: "src/ap" });
    expect(activeMention("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(activeMention("mail me@example.com", 19)).toBeNull();
    expect(activeMention("no mention here", 5)).toBeNull();
    expect(activeMention('@"quoted path', 13)).toBeNull();
  });

  it("replaces the token, quoting paths with spaces", () => {
    const text = "open @comp please";
    const mention = activeMention(text, 10);
    expect(mention).not.toBeNull();
    if (!mention) return;
    expect(applyMention(text, mention, "src/components/composer.tsx")).toEqual({
      text: "open @src/components/composer.tsx please",
      caret: 34,
    });
    expect(formatMention("My Docs/a b.md")).toBe('@"My Docs/a b.md"');
  });

  it("appends dropped files as mentions", () => {
    expect(appendMentions("", ["a.ts"])).toBe("@a.ts ");
    expect(appendMentions("check", ["a.ts", "b c.ts"])).toBe('check @a.ts @"b c.ts" ');
    expect(appendMentions("check ", [])).toBe("check ");
  });

  it("recognizes attachable images", () => {
    expect(isImagePath("C:\\shots\\Screen.PNG")).toBe(true);
    expect(isImagePath("notes.md")).toBe(false);
  });
});
