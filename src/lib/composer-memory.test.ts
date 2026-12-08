import { describe, expect, it } from "vitest";

import {
  draftKey,
  loadDraft,
  loadHistory,
  MAX_DRAFTS,
  MAX_HISTORY,
  rememberPrompt,
  saveDraft,
  stepHistory,
} from "@/lib/composer-memory";

describe("composer memory", () => {
  it("keeps one draft per chat and evicts the oldest beyond the limit", () => {
    const first = draftKey("p", "C:\\Sessions\\A.jsonl");
    expect(first).toBe(draftKey("p", "c:\\sessions\\a.jsonl"));
    expect(draftKey("p", null)).toBe("new:p");

    saveDraft(first, "half-written idea");
    expect(loadDraft(first)).toBe("half-written idea");
    saveDraft(first, "   ");
    expect(loadDraft(first)).toBe("");

    for (let index = 0; index <= MAX_DRAFTS; index += 1) saveDraft(`k${index}`, `draft ${index}`);
    expect(loadDraft("k0")).toBe("");
    expect(loadDraft(`k${MAX_DRAFTS}`)).toBe(`draft ${MAX_DRAFTS}`);
  });

  it("remembers recent prompts without duplicates and within the limit", () => {
    rememberPrompt("p", "one");
    rememberPrompt("p", "two");
    expect(rememberPrompt("p", " one ")).toEqual(["two", "one"]);
    for (let index = 0; index < MAX_HISTORY + 5; index += 1) rememberPrompt("p", `n${index}`);
    expect(loadHistory("p")).toHaveLength(MAX_HISTORY);
    expect(loadHistory("other")).toEqual([]);
  });

  it("steps through history like a shell", () => {
    const history = ["a", "b", "c"];
    expect(stepHistory(history, null, "older")).toBe(2);
    expect(stepHistory(history, 2, "older")).toBe(1);
    expect(stepHistory(history, 0, "older")).toBe(0);
    expect(stepHistory(history, 1, "newer")).toBe(2);
    expect(stepHistory(history, 2, "newer")).toBeNull();
    expect(stepHistory([], null, "older")).toBeNull();
  });
});
