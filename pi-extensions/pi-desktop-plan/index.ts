/**
 * Pi Desktop plan tool.
 *
 * Registers `todo_write`, a whole-list plan tool. The agent sends the complete checklist on every
 * call; the latest call is the current plan. State lives only in the session's tool calls and
 * results, so branching and resuming stay correct without any extra storage. Pi Desktop renders
 * the latest list as a live checklist in its side panel; the terminal UI shows the text result.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_ITEMS = 100;
const MAX_TEXT = 500;

type Status = "pending" | "in_progress" | "completed" | "cancelled";

interface PlanItem {
  content: string;
  status: Status;
}

const MARK: Record<Status, string> = {
  pending: "[ ]",
  in_progress: "[~]",
  completed: "[x]",
  cancelled: "[-]",
};

const Parameters = Type.Object({
  todos: Type.Array(
    Type.Object({
      content: Type.String({ description: "Short, imperative description of the step" }),
      status: StringEnum(["pending", "in_progress", "completed", "cancelled"] as const),
    }),
    { description: "The complete, ordered plan. Always send every item, not just changes." },
  ),
});

export default function piDesktopPlan(pi: ExtensionAPI) {
  pi.registerTool({
    name: "todo_write",
    label: "Plan",
    description:
      "Create or update the task plan for multi-step work. Send the complete ordered list every " +
      "time. Keep exactly one item in_progress while working and mark items completed as soon as " +
      "they are done. Skip this tool for trivial single-step requests.",
    promptSnippet: "todo_write: track a multi-step plan as a checklist the user can follow",
    parameters: Parameters,
    async execute(_toolCallId, params) {
      const todos: PlanItem[] = params.todos.slice(0, MAX_ITEMS).map((item) => ({
        content: item.content.trim().slice(0, MAX_TEXT),
        status: item.status,
      }));
      const done = todos.filter((item) => item.status === "completed").length;
      const lines = todos.map((item) => `${MARK[item.status]} ${item.content}`);
      return {
        content: [
          {
            type: "text",
            text: [`Plan updated: ${done}/${todos.length} completed`, ...lines].join("\n"),
          },
        ],
        details: { todos },
      };
    },
  });
}
