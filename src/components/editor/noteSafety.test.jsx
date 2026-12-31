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
// How long the disk takes over a "write", "move", "list" or "read", in
// milliseconds.
let lag = () => 0;
const wait = (work) => {
  const ms = lag(work);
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
    await wait("move");
    const done = move(path, path.replace(/[^/]*$/, name));
    await wait("move");
    return done;
  }),
  deleteEntryOnDisk: vi.fn(async (path) => {
    disk.delete(path);
  }),
  moveEntryOnDisk: vi.fn(async (path, folder) => {
    await wait("move");
    const done = move(path, `${folder}/${path.split("/").pop()}`);
    await wait("move");
    return done;
  }),
  readWorkspaceFiles: vi.fn(async (_root, _ignore, known = []) => {
    await wait("list");
    const files = [...disk].map(([path, content]) => ({
      path,
      name: path.split("/").pop(),
      is_dir: false,
      modified: stamp.get(path),
      size: content.length,
      content: known.some((file) => file.path === path && file.modified === stamp.get(path))
        ? null
        : content,
    }));
    // Read now, delivered later: what a save does in between is not in it.
    await wait("read");
    return [
      { path: "/v/Sub", name: "Sub", is_dir: true, modified: 0, size: 0, content: null },
      ...files,
    ];
  }),
  scanWorkspaceAttachments: vi.fn(async () => []),
  writeMarkdownFileOnDisk: vi.fn(async (path, text) => {
    if (slowWrite) await slowWrite;
    await wait("write");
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
    lag = (work) => (work === "read" ? 50 : 0);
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

  it("keeps the first words of an empty note when a scan ends over their save", async () => {
    await act(async () => {
      await store().createNote(null, "", "Empty");
    });
    await tick(1);
    lag = (work) => (work === "read" ? 50 : 0);
    let scanned;
    act(() => {
      scanned = store().refreshRootFromDisk({ silent: true });
    });
    await tick(1);
    type("first words");
    await act(async () => {
      await store().flushAllPendingSaves();
    });
    await tick(100);
    await act(async () => scanned);
    expect(shown()).toBe("first words");
    expect(store().getCurrentNote().content).toBe("first words");
    await tick(5000);
    expect(disk.get("/v/Empty.md")).toBe("first words");
  });

  it("does not give a deleted note's last letters to the one that had its name", async () => {
    await act(async () => {
      await store().renameItem(idOf("/v/A.md"), "C");
    });
    await act(async () => {
      await store().createNote(null, "", "A");
    });
    await tick(1);
    expect(store().currentNoteId).toBe(idOf("/v/A.md"));
    type("thrown away");
    await act(async () => {
      await store().deleteItem(idOf("/v/A.md"));
    });
    await tick(5000);
    expect(store().items.find((item) => item.id === idOf("/v/C.md")).content).toBe("note A");
    expect(disk.get("/v/C.md")).toBe("note A");
    expect(disk.has("/v/A.md")).toBe(false);
  });

  it("leaves no copy behind when a save starts just as a note is renamed", async () => {
    lag = (work) => (work === "write" ? 50 : 5);
    toEnd();
    type(" one");
    await tick(400);
    let renamed;
    act(() => {
      renamed = store().renameItem(idOf("/v/A.md"), "C");
    });
    await tick(10);
    type(" two");
    act(() => {
      store().flushNoteSave(idOf("/v/A.md"));
    });
    await tick(1000);
    await act(async () => renamed);
    await tick(5000);
    expect(disk.has("/v/A.md")).toBe(false);
    expect(disk.get("/v/C.md")).toBe("note A one two");
    expect(shown()).toBe("note A one two");
  });

  it("keeps letters typed during a rename when a scan ends in the middle of it", async () => {
    lag = (work) => (work === "move" ? 500 : 5);
    let renamed;
    let scanned;
    act(() => {
      renamed = store().renameItem(idOf("/v/A.md"), "C");
    });
    await tick(10);
    toEnd();
    type(" meanwhile");
    await tick(500);
    expect(disk.has("/v/C.md")).toBe(true);
    act(() => {
      scanned = store().refreshRootFromDisk({ silent: true });
    });
    await tick(1500);
    await act(async () => Promise.all([renamed, scanned]));
    expect(shown()).toBe("note A meanwhile");
    await tick(5000);
    expect(disk.get("/v/C.md")).toBe("note A meanwhile");
    expect(disk.has("/v/A.md")).toBe(false);
  });

  it("still sees an outside change that a scan read right after our own save", async () => {
    toEnd();
    type(" mine");
    await tick(400);
    lag = (work) => (work === "list" ? 50 : 0);
    let scanned;
    act(() => {
      scanned = store().refreshRootFromDisk({ silent: true });
    });
    await tick(1);
    await act(async () => {
      await store().saveNoteToDisk(idOf("/v/A.md"));
    });
    put("/v/A.md", "theirs");
    await tick(100);
    await act(async () => scanned);
    lag = () => 0;
    await act(async () => {
      await store().refreshRootFromDisk({ silent: true });
    });
    await tick(5000);
    expect(shown()).toBe("theirs");
    expect(disk.get("/v/A.md")).toBe("theirs");
  });

  it("does not lose a new note to a scan that began before it", async () => {
    lag = (work) => (work === "read" ? 50 : 0);
    let scanned;
    act(() => {
      scanned = store().refreshRootFromDisk({ silent: true });
    });
    await tick(20);
    lag = () => 0;
    await act(async () => {
      await store().createNote(null, "", "New");
    });
    await tick(1);
    type("kept");
    await tick(1000);
    await act(async () => scanned);
    await tick(5000);
    expect(shown()).toBe("kept");
    expect(disk.get("/v/New.md")).toBe("kept");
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
  // Every note's text begins with its own name, so a crossed wire shows. On a
  // slow disk people type, scans run and saves start while others are under way.
  const seeds = Array.from(
    { length: Number(import.meta.env.VITE_NOTE_SEEDS) || 12 },
    (_, i) => i + 1
  );
  it.each(seeds.flatMap((seed) => [`${seed} fast`, `${seed} slow`]))(
    "never crosses notes or loses text (seed %s)",
    async (name) => {
      const slow = name.endsWith("slow");
      let state = parseInt(name, 10) * 7919;
      const random = (n) => (state = (state * 48271) % 2147483647) % n;
      if (slow) lag = () => random(60);
      const expected = new Map([
        ["/v/A.md", "note A"],
        ["/v/B.md", "note B"],
      ]);
      const running = [];
      const start = (work) => act(() => void running.push(work()));
      const scan = () => start(() => store().refreshRootFromDisk({ silent: true }));
      const flush = () => start(() => store().flushAllPendingSaves());
      let at = "/v/A.md";
      let live = true;
      const write = (word) => {
        toEnd();
        type(word);
        expected.set(at, expected.get(at) + word);
      };
      for (let step = 0; step < 60; step++) {
        const action = random(slow ? 11 : 8);
        if (action < 4) {
          if (live) write(` ${step}`);
        } else if (action === 4) {
          const paths = [...expected.keys()];
          at = paths[random(paths.length)];
          await open(at);
        } else if (action === 5) {
          const view = ["source", "live", "read"][random(3)];
          await mode(view);
          live = view !== "read";
        } else if (action === 6) {
          const next = `/v/N${step}.md`;
          let done = false;
          let renamed;
          act(() => {
            renamed = store()
              .renameItem(idOf(at), `N${step}`)
              .finally(() => (done = true));
          });
          for (let i = 0; slow && !done && i < 40; i++) {
            await tick(random(30));
            const meanwhile = random(8);
            if (meanwhile === 0 && live) write(` ${step}.${i}`);
            if (meanwhile === 1) scan();
            if (meanwhile === 2) flush();
          }
          await tick(slow ? 2000 : 1);
          await act(async () => renamed);
          await tick(1);
          expected.set(next, expected.get(at));
          expected.delete(at);
          at = next;
        } else if (action === 7) {
          await tick(random(4) * 700);
        } else if (action === 8) {
          scan();
        } else if (action === 9) {
          flush();
        } else {
          const next = `/v/New${step}.md`;
          start(() => store().createNote(null, "", `New${step}`));
          await tick(1000);
          at = next;
          expected.set(at, "");
          if (live) write(`note ${step}`);
        }
        if (live) expect(shown(), `step ${step}`).toBe(expected.get(at));
      }
      await tick(5000);
      await act(async () => {
        await Promise.all(running);
      });
      lag = () => 0;
      await act(async () => {
        await store().flushAllPendingSaves();
      });
      expected.set("/v/Win.md", "line one\r\nline two\r\nline three\r\n");
      expect(Object.fromEntries(disk)).toEqual(Object.fromEntries(expected));
    },
    // A session cut off by the clock goes on typing into the next one.
    60_000
  );
});
