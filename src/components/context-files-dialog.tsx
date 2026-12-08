import { FileText, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { desktop } from "@/lib/bridge";
import { qolDesktop } from "@/lib/qol-bridge";
import type { ContextFile, ProjectRecord } from "@/lib/types";
import { errorMessage } from "@/lib/utils";
import { appStore, useAppStore } from "@/stores/app-store";

const scopeLabel: Record<ContextFile["scope"], string> = {
  project: "This project",
  parent: "Parent folder",
  global: "All projects",
};

export function ContextFilesDialog({ project }: { project: ProjectRecord }) {
  const open = useAppStore((snapshot) => Boolean(snapshot.contextFilesOpen));
  const [files, setFiles] = useState<ContextFile[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [saved, setSaved] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const dirty = content !== saved;
  const current = files.find((file) => file.path === selected) ?? null;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setStatus(null);
    void qolDesktop
      .listContextFiles(project.id)
      .then((list) => {
        if (cancelled) return;
        setFiles(list);
        setSelected((previous) =>
          previous && list.some((file) => file.path === previous)
            ? previous
            : (list[0]?.path ?? null),
        );
      })
      .catch((error) => appStore.showError(errorMessage(error)));
    return () => {
      cancelled = true;
    };
  }, [open, project.id]);

  useEffect(() => {
    if (!open || !selected) return;
    let cancelled = false;
    setLoading(true);
    void qolDesktop
      .readContextFile(project.id, selected)
      .then((text) => {
        if (cancelled) return;
        setContent(text);
        setSaved(text);
      })
      .catch((error) => {
        if (!cancelled) setStatus(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, project.id, selected]);

  function choose(path: string) {
    if (path === selected) return;
    if (dirty && !window.confirm("Discard unsaved changes?")) return;
    setStatus(null);
    setSelected(path);
  }

  async function save() {
    if (!selected) return;
    setSaving(true);
    try {
      setFiles(await qolDesktop.writeContextFile(project.id, selected, content));
      setSaved(content);
      setStatus("Saved. Pi reads context files when a session starts.");
    } catch (error) {
      setStatus(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  async function reloadPi() {
    try {
      await desktop.reloadPiResources(project.id);
      setStatus("Pi reloaded with the updated instructions.");
    } catch (error) {
      setStatus(errorMessage(error));
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value && dirty && !window.confirm("Discard unsaved changes?")) return;
        appStore.setContextFilesOpen(value);
      }}
    >
      <DialogContent className="context-dialog">
        <DialogHeader>
          <DialogTitle>Project instructions</DialogTitle>
          <DialogDescription>
            Context files Pi loads for {project.name}. Changes apply to new sessions, or reload Pi
            to apply them now.
          </DialogDescription>
        </DialogHeader>
        <div className="context-layout">
          <nav className="context-files" aria-label="Context files">
            {files.map((file) => (
              <button
                type="button"
                key={file.path}
                data-active={file.path === selected}
                aria-current={file.path === selected ? "true" : undefined}
                title={file.path}
                onClick={() => choose(file.path)}
              >
                <FileText size={13} aria-hidden />
                <span>
                  <strong>{file.label}</strong>
                  <small>
                    {scopeLabel[file.scope]}
                    {file.exists ? "" : " · new"}
                  </small>
                </span>
              </button>
            ))}
          </nav>
          <div className="context-editor">
            {loading ? (
              <div className="context-loading">
                <LoaderCircle className="spin" size={14} /> Loading
              </div>
            ) : (
              <textarea
                aria-label={current ? `Edit ${current.label}` : "Context file"}
                value={content}
                spellCheck={false}
                disabled={!current}
                placeholder={
                  current && !current.exists
                    ? "# Project instructions\n\nDescribe conventions, commands, and rules for Pi."
                    : undefined
                }
                onChange={(event) => setContent(event.target.value)}
                onKeyDown={(event) => {
                  if (event.ctrlKey && event.key.toLowerCase() === "s") {
                    event.preventDefault();
                    if (dirty) void save();
                  }
                }}
              />
            )}
            <div className="context-actions">
              <small role="status">{status ?? current?.path}</small>
              <Button size="sm" variant="ghost" onClick={() => void reloadPi()}>
                <RefreshCw size={13} /> Reload Pi
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!dirty || saving || !current}
                onClick={() => void save()}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
