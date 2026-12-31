import { act, cleanup, render } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Whose text is where. The editor, the store and the disk each hold a note's
 * text, a moment apart, and every way of losing work has been a way for the
 * three to be crossed. These run the real editor on the real store, over a
 * disk that is a Map.
 */
const disk = new Map();
let clock = 1;
const stamp = new Map();
const put = (path, text) => {
  disk.set(path, text);
  stamp.set(path, (clock += 1));
};
const move = (from, to) => {
  put(to, disk.get(from));
  disk.delete(from);
  return to;
};
let slowWrite = null;
// How long the disk takes over anything, in milliseconds.
let lag = () => 0;
const wait = () => {
  const ms = lag();
  return ms ? new Promise((resolve) => setTimeout(resolve, ms)) : undefined;
};

vi.mock("../../utils/fileSystem", () => ({
  readMarkdownFile: vi.fn(async (path) => disk.get(path)),
  createFolderOnDisk: vi.fn(),
  createMarkdownFileOnDisk: vi.fn(async (folder, name, text) => {
    put(`${folder}/${name}`, text);
    return `${folder}/${name}`;
  }),
  renameEntryOnDisk: vi.fn(async (path, name) => {
    await wait();
    const done = move(path, path.replace(/[^/]*$/, name));
    await wait();
    return done;
  }),
  deleteEntryOnDisk: vi.fn(),
  moveEntryOnDisk: vi.fn(async (path, folder) => {
    await wait();
    const done = move(path, `${folder}/${path.split("/").pop()}`);
    await wait();
    return done;
  }),
  readWorkspaceFiles: vi.fn(async (_root, _ignore, known = []) => {
    const files = [...disk].map(([path, content]) => ({
      path,
      name: path.split("/").pop(),
      is_dir: false,
      modified: stamp.get(path),
      size: content.length + 1,
      content: known.some((file) => file.path === path && file.modified === stamp.get(path))
        ? null
        : content,
    }));
    // Read now, delivered later: what a save does in between is not in it.
    await wait();
    return [
      { path: "/v/Sub", name: "Sub", is_dir: true, modified: 0, size: 0, content: null },
      ...files,
    ];
  }),
  scanWorkspaceAttachments: vi.fn(async () => []),
  writeMarkdownFileOnDisk: vi.fn(async (path, text) => {
    if (slowWrite) await slowWrite;
    await wait();
    put(path, text);
  }),
  saveMarkdownFile: vi.fn(),
}));
vi.mock("../../hooks/useExternalImageDrop", () => ({ useExternalImageDrop: () => {} }));

// jsdom has neither of these.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= () => {};

const useNotesStore = (await import("../../store/notesStore")).default;
const useSettingsStore = (await import("../../store/settingsStore")).default;
const MarkdownEditor = (await import("./MarkdownEditor")).default;

const store = () => useNotesStore.getState();
const idOf = (path) => `note::${path}`;
const view = () => EditorView.findFromDOM(document.querySelector(".cm-editor"));
const shown = () => view().state.doc.toString();
const tick = (ms = 0) => act(async () => vi.advanceTimersByTimeAsync(ms));
const open = async (path) => {
  act(() => store().selectNote(idOf(path)));
  await tick(1);
};
const type = (text, at = view().state.selection.main.head) =>
  act(() => {
    view().dispatch({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
      userEvent: "input.type",
    });
  });
const toEnd = () => act(() => view().dispatch({ selection: { anchor: view().state.doc.length } }));
const mode = async (name) => {
  act(() => useSettingsStore.getState().setEditorViewMode(name));
  await tick(1);
};

beforeEach(async () => {
  vi.useFakeTimers();
  disk.clear();
  slowWrite = null;
  lag = () => 0;
  put("/v/A.md", "note A");
  put("/v/B.md", "note B");
  put("/v/Win.md", "line one\r\nline two\r\nline three\r\n");
  store().resetStore();
  useSettingsStore.setState({ saveMode: "auto", autosaveDelay: 2000, editorViewMode: "source" });
  await act(async () => {
    await store().loadFolderFromSystem({ folderPath: "/v", folderName: "v" });
  });
  act(() => store().selectNote(idOf("/v/A.md")));
  render(<MarkdownEditor />);
  await tick(1);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("switching notes", () => {
  it("keeps undo inside its note", async () => {
    toEnd();
    type(" edited");
    await open("/v/B.md");
    act(() => {
      undo(view());
      undo(view());
    });
    expect(shown()).toBe("note B");
    await tick(5000);
    expect(disk.get("/v/B.md")).toBe("note B");
    expect(disk.get("/v/A.md")).toBe("note A edited");
    await open("/v/A.md");
    act(() => undo(view()));
    expect(shown()).toBe("note A");
  });

  it("sends the last letters to the note they were typed in, however it is left", async () => {
    toEnd();
    type(" last words");
    act(() => useNotesStore.setState({ currentNoteId: idOf("/v/B.md") }));
    await tick(5000);
    expect(disk.get("/v/A.md")).toBe("note A last words");
    expect(disk.get("/v/B.md")).toBe("note B");
  });

  it("carries the text and the undo history through every view mode", async () => {
    toEnd();
    type(" one");
    await mode("live");
    toEnd();
    type(" two");
    await mode("read");
    expect(document.querySelector(".markdown-preview").textContent).toContain("note A one two");
    await mode("source");
    expect(shown()).toBe("note A one two");
    act(() => {
      while (undo(view()));
    });
    expect(shown()).toBe("note A");
  });
});

describe("the same note under a new name", () => {
  it("keeps the cursor, the undo history and unsaved letters through a rename", async () => {
    toEnd();
    type(" unsaved");
    await act(async () => {
      await store().renameItem(idOf("/v/A.md"), "Renamed");
    });
    await tick(1);
    expect(store().currentNoteId).toBe(idOf("/v/Renamed.md"));
    type(" and more");
    expect(shown()).toBe("note A unsaved and more");
    await tick(5000);
    expect(disk.get("/v/Renamed.md")).toBe("note A unsaved and more");
    act(() => {
      while (undo(view()));
    });
    expect(shown()).toBe("note A");
  });

  it("writes unsaved edits before a rename in manual mode too", async () => {
    useSettingsStore.setState({ saveMode: "manual" });
    toEnd();
    type(" by hand");
    await act(async () => {
      await store().renameItem(idOf("/v/A.md"), "Hand");
    });
    await tick(1);
    expect(shown()).toBe("note A by hand");
    expect(disk.get("/v/Hand.md")).toBe("note A by hand");
  });

  it("keeps unsaved letters through a move", async () => {
    toEnd();
    type(" moved");
    await act(async () => {
      await store().moveItem(idOf("/v/A.md"), "folder::/v/Sub");
    });
    await tick(1);
    expect(shown()).toBe("note A moved");
    expect(disk.get("/v/Sub/A.md")).toBe("note A moved");
  });

  it("goes on at the cursor when a scratch note becomes a file", async () => {
    act(() => store().createScratchNote());
    await tick(1);
    type("Hello world");
    await tick(400);
    expect(store().currentNoteId).toMatch(/^note::\/v\/Untitled/);
    type(" more");
    expect(shown()).toBe("Hello world more");
  });

  it("does not take a new note at an old path for the one that left it", async () => {
    await act(async () => {
      await store().renameItem(idOf("/v/A.md"), "C");
    });
    await tick(1);
    put("/v/A.md", "a new note");
    await act(async () => {
      await store().refreshRootFromDisk({ silent: true });
    });
    await open("/v/A.md");
    await open("/v/C.md");
    act(() => {
      while (undo(view()));
    });
    expect(shown()).toBe("note A");
  });
});

describe("the disk", () => {
  it("does not go back to an older copy when a scan and a save overlap", async () => {
    toEnd();
    type(" one");
    await tick(2400);
    let scanned;
    lag = () => 50;
    act(() => {
      scanned = store().refreshRootFromDisk({ silent: true });
    });
    lag = () => 0;
    type(" two");
    await act(async () => {
      await store().flushAllPendingSaves();
    });
    await tick(100);
    await act(async () => scanned);
    await open("/v/B.md");
    await open("/v/A.md");
    await tick(5000);
    expect(shown()).toBe("note A one two");
    expect(disk.get("/v/A.md")).toBe("note A one two");
  });

  it("keeps an HTML document's unsaved edits through a rename", async () => {
    useSettingsStore.setState({ saveMode: "manual" });
    put("/v/P.html", "<p>a</p>");
    await act(async () => {
      await store().refreshRootFromDisk({ silent: true });
    });
    await open("/v/P.html");
    act(() => store().updateNote(idOf("/v/P.html"), "<p>LONG a</p>"));
    lag = () => 5;
    let done;
    act(() => {
      done = store().renameItem(idOf("/v/P.html"), "Q");
    });
    await tick(400);
    await act(async () => done);
    await tick(400);
    expect(disk.get("/v/Q.html")).toBe("<p>LONG a</p>");
    expect(store().getCurrentNote().content).toBe("<p>LONG a</p>");
    expect(disk.has("/v/P.html")).toBe(false);
  });

  it("keeps Windows line endings, and edits between them", async () => {
    await open("/v/Win.md");
    act(() => {
      const { doc } = view().state;
      view().dispatch({
        changes: { from: doc.line(2).from, to: doc.line(2).to, insert: "```\ncode\n```" },
      });
    });
    expect(view().state.doc.lines).toBe(6);
    await tick(5000);
    expect(disk.get("/v/Win.md")).toBe("line one\r\n```\r\ncode\r\n```\r\nline three\r\n");
  });

  it("does not call a note saved when it was typed on during the save", async () => {
    let finish;
    slowWrite = new Promise((resolve) => {
      finish = resolve;
    });
    toEnd();
    type(" first");
    await tick(2400);
    type(" second");
    await tick(400);
    finish();
    slowWrite = null;
    await tick(1);
    expect(store().dirtyNoteIds).toContain(idOf("/v/A.md"));
    await act(async () => {
      await store().flushAllPendingSaves();
    });
    expect(disk.get("/v/A.md")).toBe("note A first second");
  });

  it("does not put old text back over a change made outside", async () => {
    toEnd();
    type(" mine");
    await tick(400);
    await act(async () => {
      await store().saveNoteToDisk(idOf("/v/A.md"));
      put("/v/A.md", "theirs");
      await store().refreshRootFromDisk({ silent: true });
    });
    await tick(5000);
    expect(shown()).toBe("theirs");
    expect(disk.get("/v/A.md")).toBe("theirs");
  });

  it("ticks the task that was clicked, whatever else looks like one", async () => {
    put("/v/Inner.md", "- [ ] inside another note");
    put(
      "/v/Tasks.md",
      "![[Inner]]\n\n%% - [ ] hidden %%\n\n- [ ]\n- [ ] _first_\n\n```\n- [ ] example\n```\n\n> 1. [ ] **second**\n"
    );
    await act(async () => {
      await store().refreshRootFromDisk({ silent: true });
    });
    await open("/v/Tasks.md");
    await mode("read");
    const boxes = [...document.querySelectorAll("input[data-task-line]")];
    expect(boxes.map((box) => box.closest("li").textContent.trim())).toEqual(["first", "second"]);
    expect(document.querySelector(".markdown-preview em").textContent).toBe("first");
    expect(document.querySelector(".md-transclusion input").disabled).toBe(true);
    act(() => boxes[1].click());
    await tick(5000);
    expect(disk.get("/v/Tasks.md")).toContain("> 1. [x] **second**");
    expect(disk.get("/v/Tasks.md")).toContain("- [ ] _first_");
    expect(disk.get("/v/Inner.md")).toBe("- [ ] inside another note");
  });
});

describe("a long session", () => {
  // Every note's text begins with its own name, so a crossed wire shows.
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
    "never crosses notes or loses text (seed %i)",
    async (seed) => {
      let state = seed * 7919;
      const random = (n) => (state = (state * 48271) % 2147483647) % n;
      const expected = new Map([
        ["/v/A.md", "note A"],
        ["/v/B.md", "note B"],
      ]);
      let at = "/v/A.md";
      let live = true;
      for (let step = 0; step < 60; step++) {
        const action = random(8);
        if (action < 4 && live) {
          const word = ` ${step}`;
          toEnd();
          type(word);
          expected.set(at, expected.get(at) + word);
        } else if (action === 4) {
          const paths = [...expected.keys()];
          at = paths[random(paths.length)];
          await open(at);
        } else if (action === 5) {
          const name = ["source", "live", "read"][random(3)];
          await mode(name);
          live = name !== "read";
        } else if (action === 6) {
          const next = `/v/N${step}.md`;
          await act(async () => {
            await store().renameItem(idOf(at), `N${step}`);
          });
          await tick(1);
          expected.set(next, expected.get(at));
          expected.delete(at);
          at = next;
        } else {
          await tick(random(4) * 700);
        }
        if (live) expect(shown(), `step ${step}`).toBe(expected.get(at));
      }
      await act(async () => {
        await store().flushAllPendingSaves();
      });
      for (const [path, text] of expected) expect(disk.get(path), path).toBe(text);
    }
  );
});
