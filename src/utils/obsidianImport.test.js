import { describe, it, expect } from "vitest";
import {
  parseObsidianConfig,
  extractObsidianBookmarkPaths,
  analyzeObsidianNotes,
  resolveBookmarkNoteIds,
} from "./obsidianImport";

describe("parseObsidianConfig", () => {
  it("parses app.json, daily-notes.json, appearance.json, and bookmarks.json", () => {
    const config = parseObsidianConfig({
      "app.json": JSON.stringify({
        attachmentFolderPath: "./assets",
        useMarkdownLinks: false,
        userIgnoreFilters: ["Archive/", "*.excalidraw.md"],
        showLineNumber: true,
      }),
      "daily-notes.json": JSON.stringify({
        folder: "Journal/Daily",
        format: "YYYY-MM-DD ddd",
        template: "Templates/Daily",
      }),
      "appearance.json": JSON.stringify({
        theme: "obsidian",
      }),
      "bookmarks.json": JSON.stringify({
        items: [
          { type: "file", path: "Home.md" },
          {
            type: "group",
            title: "Work",
            items: [{ type: "file", path: "Work/Roadmap.md" }],
          },
        ],
      }),
      "community-plugins.json": JSON.stringify([
        "dataview",
        "obsidian-rtl",
        "obsidian-excalidraw-plugin",
      ]),
    });

    expect(config.attachmentFolder).toBe("./assets");
    expect(config.imageLinkStyle).toBe("wikilink");
    expect(config.ignoreFilters).toEqual(["Archive/", "*.excalidraw.md"]);
    expect(config.showLineNumbers).toBe(true);
    expect(config.dailyNotesFolder).toBe("Journal/Daily");
    expect(config.dailyNotesFormat).toBe("YYYY-MM-DD ddd");
    expect(config.dailyNotesTemplate).toBe("Templates/Daily");
    expect(config.colorScheme).toBe("dark");
    expect(config.bookmarkPaths).toEqual(["Home.md", "Work/Roadmap.md"]);
    expect(config.hasRtlPlugin).toBe(true);
    expect(config.hasDataviewPlugin).toBe(true);
    expect(config.hasExcalidrawPlugin).toBe(true);
  });

  it("handles empty or malformed JSON gracefully", () => {
    const config = parseObsidianConfig({
      "app.json": "{not valid json",
    });
    expect(config.attachmentFolder).toBeNull();
    expect(config.imageLinkStyle).toBe("wikilink");
    expect(config.dailyNotesFormat).toBe("YYYY-MM-DD");
    expect(config.bookmarkPaths).toEqual([]);
  });
});

describe("extractObsidianBookmarkPaths", () => {
  it("deduplicates bookmarks across bookmarks.json and legacy starred.json", () => {
    const paths = extractObsidianBookmarkPaths(
      { items: [{ type: "file", path: "Notes/Alpha.md" }] },
      {
        items: [
          { type: "file", path: "Notes/Alpha.md" },
          { type: "file", path: "Beta.md" },
        ],
      }
    );
    expect(paths).toEqual(["Notes/Alpha.md", "Beta.md"]);
  });
});

describe("analyzeObsidianNotes", () => {
  it("counts callouts, highlights, RTL notes, aliases, and excalidraw files", () => {
    const report = analyzeObsidianNotes([
      { type: "folder", name: "Projects" },
      {
        type: "note",
        name: "Persian Note",
        filePath: "/vault/Persian Note.md",
        links: [{ key: "other" }],
        properties: { aliases: ["یادداشت فارسی"] },
        content: "> [!tip] نکته مهم\n> متن ==برجسته== فارسی\n```dataview\nLIST\n```",
      },
      {
        type: "note",
        name: "Diagram.excalidraw",
        filePath: "/vault/Diagram.excalidraw.md",
        links: [],
        content: "drawing",
      },
    ]);

    expect(report).toEqual({
      noteCount: 2,
      folderCount: 1,
      wikiLinkCount: 1,
      calloutCount: 1,
      highlightCount: 1,
      aliasCount: 1,
      rtlNoteCount: 1,
      excalidrawCount: 1,
      dataviewBlockCount: 1,
    });
  });
});

describe("resolveBookmarkNoteIds", () => {
  it("resolves vault-relative bookmark paths to Marky note IDs", () => {
    const ids = resolveBookmarkNoteIds(
      ["Work/Roadmap.md", "Home.md"],
      [
        { id: "n1", type: "note", name: "Home", filePath: "/vault/Home.md" },
        { id: "n2", type: "note", name: "Roadmap", filePath: "/vault/Work/Roadmap.md" },
      ],
      "/vault"
    );
    expect(ids).toEqual(["n2", "n1"]);
  });
});
