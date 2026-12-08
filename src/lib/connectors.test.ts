import {
  draftFromRecord,
  emptyDraft,
  inputFromDraft,
  parseConnectorStatus,
} from "@/lib/connectors";
import type { ConnectorRecord } from "@/lib/types";

const record: ConnectorRecord = {
  id: "c1",
  name: "github",
  enabled: true,
  transport: "http",
  command: null,
  args: [],
  cwd: null,
  url: "https://api.example.com/mcp",
  envKeys: [],
  headerKeys: ["Authorization"],
  timeoutSeconds: 30,
  exposure: null,
  description: null,
};

describe("connector status parsing", () => {
  it("parses tolerant, bounded status payloads", () => {
    const status = parseConnectorStatus(
      JSON.stringify({
        version: 1,
        mode: "client",
        servers: [
          {
            name: "files",
            state: "connected",
            toolCount: 2,
            tools: [{ name: "mcp__files__read", description: "Read" }, { name: 3 }, "x"],
          },
          { name: "broken", state: "exploded", error: "e".repeat(5000) },
          { state: "connected" },
        ],
        warnings: ["missing", 4],
      }),
    );
    expect(status?.servers).toHaveLength(2);
    expect(status?.servers[0]).toEqual({
      name: "files",
      state: "connected",
      error: null,
      toolCount: 2,
      tools: [{ name: "mcp__files__read", description: "Read" }],
    });
    expect(status?.servers[1].state).toBe("error");
    expect(status?.servers[1].error).toHaveLength(2000);
    expect(status?.warnings).toEqual(["missing"]);
  });

  it("ignores cleared or malformed payloads", () => {
    expect(parseConnectorStatus(undefined)).toBeNull();
    expect(parseConnectorStatus("{")).toBeNull();
    expect(parseConnectorStatus('{"servers":1}')).toBeNull();
  });
});

describe("connector drafts", () => {
  it("keeps stored secrets when their value is left blank", () => {
    const draft = draftFromRecord(record);
    draft.secrets.push({ key: " X-Team ", value: "team-1", stored: false });
    draft.secrets.push({ key: "", value: "", stored: false });
    expect(inputFromDraft(draft)).toMatchObject({
      id: "c1",
      transport: "http",
      command: null,
      url: "https://api.example.com/mcp",
      env: [],
      headers: [
        { key: "Authorization", value: null },
        { key: "X-Team", value: "team-1" },
      ],
      timeoutSeconds: 30,
    });
  });

  it("splits arguments by line for command connectors", () => {
    const input = inputFromDraft({
      ...emptyDraft(),
      name: " files ",
      command: "npx",
      args: "-y\r\n@modelcontextprotocol/server-filesystem\n\n.",
      secrets: [{ key: "TOKEN", value: "t", stored: false }],
      timeoutSeconds: "abc",
    });
    expect(input).toMatchObject({
      name: "files",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      env: [{ key: "TOKEN", value: "t" }],
      headers: [],
      url: null,
      timeoutSeconds: null,
    });
  });
});
