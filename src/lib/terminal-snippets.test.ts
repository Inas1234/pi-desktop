import { buildTerminalInput, preferredShell, snippetKind } from "@/lib/terminal-snippets";
import type { TerminalShell } from "@/lib/types";

describe("terminal snippets", () => {
  it("recognizes runnable fence languages and ignores others", () => {
    expect(snippetKind("bash")).toBe("posix");
    expect(snippetKind("PowerShell")).toBe("powershell");
    expect(snippetKind("bat")).toBe("cmd");
    expect(snippetKind("py")).toBe("python");
    expect(snippetKind("js")).toBe("node");
    expect(snippetKind("rust")).toBeNull();
    expect(snippetKind("json")).toBeNull();
    expect(snippetKind(undefined)).toBeNull();
  });

  it("never ends input with a newline, so nothing runs without Enter", () => {
    const shells: TerminalShell[] = ["powershell", "pwsh", "cmd", "gitBash"];
    for (const shell of shells) {
      const input = buildTerminalInput("posix", "ls -la\r\n\n", shell);
      expect(input).toEqual({ ok: true, text: "ls -la" });
    }
    const python = buildTerminalInput("python", "print(1)\n", "gitBash");
    expect(python.ok && python.text.endsWith("\n")).toBe(false);
  });

  it("strips console prompts and drops output lines", () => {
    expect(buildTerminalInput("posix", "$ pnpm install\nDone.\n$ pnpm test", "gitBash")).toEqual({
      ok: true,
      text: "pnpm install\npnpm test",
    });
  });

  it("feeds interpreter code through stdin for each shell", () => {
    expect(buildTerminalInput("python", "print('hi')", "powershell")).toEqual({
      ok: true,
      text: "@'\nprint('hi')\n'@ | python -",
    });
    expect(buildTerminalInput("node", "console.log(1)", "gitBash")).toEqual({
      ok: true,
      text: "node - <<'PI_EOF'\nconsole.log(1)\nPI_EOF",
    });
    expect(buildTerminalInput("python", "print(1)", "cmd")).toEqual({
      ok: true,
      text: 'python -c "print(1)"',
    });
  });

  it("refuses code that would escape its wrapper", () => {
    expect(buildTerminalInput("python", "x = '''\n'@\n'''", "pwsh").ok).toBe(false);
    expect(buildTerminalInput("node", "a\nPI_EOF\nb", "gitBash").ok).toBe(false);
    expect(buildTerminalInput("python", "a = 1\nprint(a)", "cmd").ok).toBe(false);
    expect(buildTerminalInput("posix", "  \n", "cmd").ok).toBe(false);
  });

  it("prefers a matching shell for new tabs", () => {
    const all = new Set<TerminalShell>(["powershell", "pwsh", "cmd", "gitBash"]);
    expect(preferredShell("posix", all, "powershell")).toBe("gitBash");
    expect(preferredShell("posix", new Set(["powershell"]), "powershell")).toBe("powershell");
    expect(preferredShell("cmd", all, "powershell")).toBe("cmd");
    expect(preferredShell("powershell", all, "gitBash")).toBe("pwsh");
    expect(preferredShell("python", all, "pwsh")).toBe("pwsh");
  });
});
