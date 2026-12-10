import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { appStore, useAppStore } from "@/stores/app-store";

interface ShortcutGroup {
  title: string;
  items: [keys: string, description: string][];
}

export function shortcutGroups(quickEntryShortcut: string): ShortcutGroup[] {
  return [
    {
      title: "App",
      items: [
        ["Ctrl+N", "New chat"],
        ["Ctrl+K", "Command palette"],
        ["Ctrl+B", "Toggle sidebar"],
        ["Ctrl+Shift+F", "Search chats"],
        ["Ctrl+P", "Open a project file"],
        ["Ctrl+L", "Choose model"],
        ["Ctrl+,", "Settings"],
        ["Ctrl+/", "Keyboard shortcuts"],
        [quickEntryShortcut || "Off", "Quick entry from anywhere"],
      ],
    },
    {
      title: "Composer",
      items: [
        ["Enter", "Send, or steer while Pi works"],
        ["Alt+Enter", "Queue a follow-up"],
        ["Shift+Enter", "New line"],
        ["↑ / ↓", "Previous prompts (empty composer)"],
        ["@", "Mention a project file"],
        ["/", "Commands"],
        ["Shift+Tab", "Cycle thinking level"],
        ["Esc", "Stop Pi"],
        ["Ctrl+V", "Paste an image or file"],
      ],
    },
    {
      title: "Files",
      items: [
        ["Ctrl+Shift+E", "Show or hide Files"],
        ["Double-click", "Edit the file"],
        ["Ctrl+S", "Save"],
        ["Esc", "Stop editing"],
        ["Ctrl+click a path", "Open it in VS Code or the default app"],
      ],
    },
  ];
}

export function ShortcutHelp() {
  const open = useAppStore((snapshot) => Boolean(snapshot.shortcutsOpen));
  const quickEntryShortcut = useAppStore(
    (snapshot) => snapshot.settings.quickEntryShortcut ?? "Ctrl+Alt+P",
  );
  return (
    <Dialog open={open} onOpenChange={(value) => appStore.setShortcutsOpen(value)}>
      <DialogContent className="shortcut-dialog">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>Press Ctrl+/ any time to show this list.</DialogDescription>
        </DialogHeader>
        <div className="shortcut-groups">
          {shortcutGroups(quickEntryShortcut).map((group) => (
            <section key={group.title}>
              <h3>{group.title}</h3>
              <dl>
                {group.items.map(([keys, description]) => (
                  <div key={description}>
                    <dt>
                      {keys.split(/(?<=\S)\+(?=\S)/).map((key, index) => (
                        <span key={`${description}-${key}`}>
                          {index > 0 && "+"}
                          <kbd>{key}</kbd>
                        </span>
                      ))}
                    </dt>
                    <dd>{description}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
