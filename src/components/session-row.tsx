import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Archive,
  ArchiveRestore,
  FileDown,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import { useState } from "react";

import type { SessionSummary } from "@/lib/types";
import { relativeTime } from "@/lib/utils";
import { appStore } from "@/stores/app-store";

interface SessionRowProps {
  projectId: string;
  session: SessionSummary;
  title: string;
  selected: boolean;
  activity: "running" | "attention" | undefined;
  sessionChanging: boolean;
  pinned: boolean;
  archived: boolean;
  confirmingDelete: boolean;
  deleting: boolean;
  onOpen: () => void;
  onRequestDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}

export function SessionRow({
  projectId,
  session,
  title,
  selected,
  activity,
  sessionChanging,
  pinned,
  archived,
  confirmingDelete,
  deleting,
  onOpen,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: SessionRowProps) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(title);

  async function commitRename() {
    const next = name.trim();
    if (!next || next === title) {
      setRenaming(false);
      return;
    }
    const renamed = await appStore.renameSessionAt(projectId, session.path, next);
    if (renamed) setRenaming(false);
  }

  return (
    <div
      className="session-row"
      data-active={selected}
      data-activity={activity}
      data-pinned={pinned}
      data-archived={archived}
    >
      {renaming ? (
        <input
          className="session-rename"
          aria-label={`Rename ${title}`}
          value={name}
          maxLength={200}
          // biome-ignore lint/a11y/noAutofocus: rename opens from an explicit menu action.
          autoFocus
          onChange={(event) => setName(event.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void commitRename();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setName(title);
              setRenaming(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="session-row-open"
          aria-label={`Open session ${title}`}
          disabled={sessionChanging}
          onClick={onOpen}
        >
          <span className="session-prefix">
            {selected ? ">" : activity === "attention" ? "!" : activity ? "●" : "·"}
          </span>
          <strong>{title}</strong>
          {pinned && <Pin className="session-pin" size={10} aria-label="Pinned" />}
          {archived && <Archive className="session-pin" size={10} aria-label="Archived" />}
          <time>{relativeTime(session.updatedAt)}</time>
        </button>
      )}
      {confirmingDelete ? (
        <div className="session-delete-actions">
          <button
            type="button"
            className="session-delete-confirm"
            aria-label={`Move ${title} to Recycle Bin`}
            title="Move to Recycle Bin"
            disabled={deleting}
            onClick={onConfirmDelete}
          >
            {deleting ? <LoaderCircle className="spin" size={12} /> : <Trash2 size={12} />}
          </button>
          <button
            type="button"
            className="session-delete-cancel"
            aria-label={`Cancel deleting ${title}`}
            title="Cancel"
            disabled={deleting}
            onClick={onCancelDelete}
          >
            &times;
          </button>
        </div>
      ) : (
        !renaming && (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                className="session-more"
                aria-label={`Chat actions for ${title}`}
                title="Chat actions"
              >
                <MoreHorizontal size={13} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="menu-content" sideOffset={4} align="end">
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() => {
                    setName(title);
                    setRenaming(true);
                  }}
                >
                  <Pencil size={13} /> Rename
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() =>
                    void appStore.setChatMark(projectId, session.path, "pinned", !pinned)
                  }
                >
                  {pinned ? <PinOff size={13} /> : <Pin size={13} />} {pinned ? "Unpin" : "Pin"}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() =>
                    void appStore.setChatMark(projectId, session.path, "archived", !archived)
                  }
                >
                  {archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}{" "}
                  {archived ? "Unarchive" : "Archive"}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="menu-item"
                  onSelect={() => void appStore.exportChat(projectId, session.path)}
                >
                  <FileDown size={13} /> Export Markdown
                </DropdownMenu.Item>
                {!session.isActive && (
                  <>
                    <DropdownMenu.Separator className="menu-separator" />
                    <DropdownMenu.Item className="menu-item danger-text" onSelect={onRequestDelete}>
                      <Trash2 size={13} /> Move to Recycle Bin
                    </DropdownMenu.Item>
                  </>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        )
      )}
    </div>
  );
}
