import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  forwardRef,
  useImperativeHandle,
  useRef,
  useMemo,
  lazy,
  Suspense,
} from "react";
import { createPortal } from "react-dom";
import { EditorView } from "@codemirror/view";
import CreateNoteModal from "../modals/CreateNoteModal";
import CodeMirrorEditor from "./CodeMirrorEditor";
import SelectionToolbar from "./SelectionToolbar";
import OutlineRail from "./OutlineRail";
import EditorScrollFade from "./EditorScrollFade";
import EditorActionsMenu from "./EditorActionsMenu";
import LinkPreview from "./LinkPreview";
import { flipDirection, tidyPersianText, toggleFormat } from "./editorCommands";
import HtmlDocumentEditor from "./HtmlDocumentEditor";
import { isHtmlDocument } from "../../utils/documentKind";
import useNotesStore, { SETTINGS_TAB_ID, registerPendingEditFlusher } from "../../store/notesStore";
import useUIStore from "../../store/uiStore";
import useSettingsStore, { editorWidthValue, normalizeViewMode } from "../../store/settingsStore";
import { startMarkdownRender } from "./markdownPreview";
import { parseHeadings } from "../../utils/headings";
import { saveMarkdownFile } from "../../utils/fileSystem";
import { detectDocumentDirection, resolvePropertiesDirection } from "../../utils/bidi";
import { isExternalUrl } from "../../utils/sanitizeHtml";
import { openExternalUrl } from "../../utils/htmlDocuments";
import { resolveNoteHref } from "../../utils/noteLinks";
import { usesCrlf } from "../../utils/lineBreaks";
import { takeNoteRename } from "../../utils/noteIdentity";
import { toggleTaskAt } from "../../utils/taskList";
import { slugify } from "../../utils/slugify";
import { countWords } from "../../utils/workspaceStats";
import { getNoteProperties } from "../../utils/frontmatter";
import { setAttachmentContext } from "../../utils/attachments";
import { copyText } from "../../utils/clipboard";
import { copyDroppedImages, saveImageAttachment } from "../../utils/attachmentSaver";
import { useExternalImageDrop } from "../../hooks/useExternalImageDrop";
import { LoadingState, Skeleton, SkeletonCards, SkeletonLines } from "../ui/Loading";
import "./MarkdownPreview.css";

const ExportModal = lazy(() => import("../modals/ExportModal"));
const SettingsPage = lazy(() => import("../settings/SettingsPage"));
const NoteHistoryModal = lazy(() => import("../modals/NoteHistoryModal"));
const WorkspaceDashboard = lazy(() => import("../dashboard/WorkspaceDashboard"));
const NotePropertiesPanel = lazy(() => import("./NotePropertiesPanel"));

// Lazy-load mermaid only when needed (large dependency ~1.5MB)
let mermaidPromise = null;
let lastReadMermaidTheme = null;
const getMermaid = () => {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((m) => m.default);
  }
  return mermaidPromise;
};

const renderDiagrams = async (nodes) => {
  try {
    const mermaid = await getMermaid();
    const isDark = document.documentElement.getAttribute("data-theme") !== "light";
    const theme = isDark ? "dark" : "default";
    if (lastReadMermaidTheme !== theme) {
      lastReadMermaidTheme = theme;
      mermaid.initialize({
        startOnLoad: false,
        theme,
        securityLevel: "strict",
        fontFamily: "inherit",
      });
    }
    await mermaid.run({ nodes });
  } catch (error) {
    console.error("Mermaid rendering failed:", error);
  }
};

// Boxes that stand for a task in this note, not in one embedded in it.
const TASK_BOX = 'input[type="checkbox"][data-task-line]';

const countLines = (text) => text.split("\n").length;

// Markdown characters rendered at a time in Read mode: a couple of screens,
// and about a frame's work.
const PIECE_SIZE = 4000;

// Source / Live / Read, each with a glyph: angle brackets, a pen, an open book.
const VIEW_MODE_OPTIONS = [
  { id: "source", label: "Source", icon: "m8 7-5 5 5 5M16 7l5 5-5 5" },
  { id: "live", label: "Live", icon: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" },
  {
    id: "read",
    label: "Read",
    icon: "M3 5.5c3-1 6-1 9 1 3-2 6-2 9-1v13c-3-1-6-1-9 1-3-2-6-2-9-1zM12 6.5v13",
  },
];

/**
 * Where each note was last being read, so opening it again, or switching
 * between Live and Read, lands on the same line instead of at the top.
 * `line` is what the modes have in common; `top` is exact within one mode.
 */
const readingPositions = new Map();
const POSITION_LIMIT = 200;

const rememberPosition = (noteId, position) => {
  if (!noteId) return;
  readingPositions.delete(noteId);
  readingPositions.set(noteId, position);
  if (readingPositions.size > POSITION_LIMIT) {
    readingPositions.delete(readingPositions.keys().next().value);
  }
};

/**
 * Between a source line and a height on the Read page, going by the headings
 * around it: they are the only blocks whose line is known for certain.
 */
const landmarksOf = (container, lastLine) => {
  const top = container.getBoundingClientRect().top;
  const marks = [{ line: 1, y: 0 }];
  for (const el of container.querySelectorAll("[data-line]")) {
    marks.push({ line: Number(el.dataset.line), y: el.getBoundingClientRect().top - top, el });
  }
  marks.push({ line: Math.max(lastLine, marks[marks.length - 1].line), y: container.offsetHeight });
  return marks;
};
const interpolate = (marks, from, to, value) => {
  let i = 1;
  while (i < marks.length - 1 && marks[i][from] <= value) i += 1;
  const a = marks[i - 1];
  const b = marks[i];
  const share = b[from] > a[from] ? (value - a[from]) / (b[from] - a[from]) : 0;
  return a[to] + Math.min(1, Math.max(0, share)) * (b[to] - a[to]);
};

const MarkdownEditor = forwardRef((props, ref) => {
  const { onOpenKeymapsModal, initialSettingsSection, focusMode = false } = props;
  const {
    currentNoteId,
    updateNote,
    getCurrentNote,
    findNoteByLinkTarget,
    selectNote,
    createNote,
    rootFolderPath,
    saveCurrentNoteToDisk,
    updateNotePath,
    isNoteDirty,
    saveError,
    clearSaveError,
    getRecoveredDraft,
    discardRecoveredDraft,
    getNotes,
    getAllTags,
  } = useNotesStore();

  const { addNotification, setShowWorkspaceModal } = useUIStore();
  const titlebarSlot = useUIStore((state) => state.titlebarSlot);
  const {
    vimMode,
    saveMode,
    typewriterMode: typewriterModeEnabled,
    showLineNumbers,
    editorWidth,
    vimVisualLineMotion,
    keymaps,
    attachmentFolder,
    textDirection: globalTextDirection,
    imageLinkStyle,
    editorViewMode,
    setEditorViewMode,
  } = useSettingsStore();
  // One measure for every view mode. Published as a CSS variable so the
  // rendered preview sheet (MarkdownPreview.css) reads the same value the
  // editor pane is capped at, instead of hard-coding its own.
  const measure = editorWidthValue(editorWidth);

  // The note's text lives in a ref, not in state: a letter typed must not
  // re-render this component. While the editor is ahead, `read` fetches the
  // text from it, and only when something needs it.
  const textRef = useRef(null);
  if (textRef.current === null) {
    textRef.current = { text: getCurrentNote()?.content || "", read: null };
  }
  const readText = useCallback(() => {
    const held = textRef.current;
    if (held.read) {
      held.text = held.read();
      held.read = null;
    }
    return held.text;
  }, []);
  // Which note the text belongs to, and a counter that moves when the text was
  // changed from outside the editor, which is the editor's cue to take it.
  const [source, setSource] = useState({
    noteId: currentNoteId,
    version: 0,
    renamedFrom: null,
  });
  // The text a moment after typing stops: for the outline, the counts and Read.
  const [debouncedMarkdown, setDebouncedMarkdown] = useState(() => textRef.current.text);
  const loadText = useCallback((text, noteId) => {
    textRef.current = { text, read: null };
    setSource((prev) => ({
      noteId: noteId === undefined ? prev.noteId : noteId,
      version: prev.version + 1,
      renamedFrom: null,
    }));
    setDebouncedMarkdown(text);
  }, []);
  const lineSeparator = useMemo(() => (usesCrlf(readText()) ? "\r\n" : null), [source]);
  // "source" (raw), "live" (inline preview), or "read" (rendered). Persisted,
  // so the editor reopens in whichever mode was picked last.
  const viewMode = normalizeViewMode(editorViewMode);
  const setViewMode = setEditorViewMode;
  const [selection, setSelection] = useState({ empty: true }); // for the bubble toolbar
  const [showExportModal, setShowExportModal] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [showCreateNoteModal, setShowCreateNoteModal] = useState(false);
  const [pendingNoteName, setPendingNoteName] = useState("");
  // 1-based document line the outline rail highlights against — the line at the
  // top of the viewport, so the rail tracks reading position, not the cursor.
  const [outlineLine, setOutlineLine] = useState(1);
  const [showProperties, setShowProperties] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [showSavedIndicator, setShowSavedIndicator] = useState(false);

  // Search state
  const [searchMatches, setSearchMatches] = useState([]);
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
  const [vimModeStatus, setVimModeStatus] = useState({ mode: "normal", keyBuffer: "" });

  const updateTimerRef = useRef(null);
  const savedIndicatorTimerRef = useRef(null);
  const editorRef = useRef(null);
  const editorPaneRef = useRef(null); // Outer scroll container for the editor pane
  const previewPaneRef = useRef(null);
  const contentAreaRef = useRef(null);
  const highlightTimeoutRef = useRef(null);
  const localEditPendingRef = useRef(false);
  const localEditNoteIdRef = useRef(null);

  // Which note the renderers resolve image paths against. Set during render
  // rather than in an effect: both preview paths (the read-mode sheet and the
  // Live-mode widgets) render from this same pass, and an effect would leave
  // the first render of a newly opened note resolving against the previous one.
  const currentNoteFilePath = getCurrentNote()?.filePath || null;
  // HTML documents have an editor of their own (rendered below, in place of
  // this one); the markdown-only machinery here stands down for them.
  const isHtmlCurrent = isHtmlDocument(getCurrentNote());
  const htmlEditorRef = useRef(null);
  setAttachmentContext({ notePath: currentNoteFilePath, vaultRoot: rootFolderPath });

  // Pasting or dropping an image: write it into the vault, hand back the
  // markdown that links to it. Note-relative, so the vault stays portable.
  const handleSaveImage = useCallback(
    async (file) => {
      const { markdown: imageMarkdown } = await saveImageAttachment({
        file,
        notePath: currentNoteFilePath,
        vaultRoot: rootFolderPath,
        attachmentFolder,
        imageLinkStyle,
      });
      return imageMarkdown;
    },
    [currentNoteFilePath, rootFolderPath, attachmentFolder, imageLinkStyle]
  );

  const handleImageError = useCallback(
    (error) => {
      addNotification(error?.message || "Could not add that image.", "error");
    },
    [addNotification]
  );

  // Files dragged in from Finder / Explorer. They arrive as paths rather than
  // bytes, so they are copied on the Rust side; the markdown lands at the drop
  // caret, not at the text cursor, because that is where the user aimed.
  const handleDropImages = useCallback(
    async (paths, pos) => {
      const view = editorRef.current?.getView();
      if (!view || paths.length === 0) return;

      try {
        const { markdown: links } = await copyDroppedImages({
          paths,
          notePath: currentNoteFilePath,
          vaultRoot: rootFolderPath,
          attachmentFolder,
          imageLinkStyle,
        });
        if (links.length === 0) return;

        const at = Math.max(0, Math.min(pos ?? view.state.doc.length, view.state.doc.length));
        const line = view.state.doc.lineAt(at);
        // An image belongs on a line of its own, so it is separated from any
        // text already sharing the drop line — but only on the side that has
        // text, or the note grows blank lines it never asked for.
        const before = at > line.from ? "\n" : "";
        const after = at < line.to ? "\n" : "";
        const insert = `${before}${links.join("\n")}${after}`;

        view.dispatch({
          changes: { from: at, insert },
          selection: { anchor: at + insert.length },
          scrollIntoView: true,
        });
        view.focus();
      } catch (error) {
        handleImageError(error);
      }
    },
    [currentNoteFilePath, rootFolderPath, attachmentFolder, imageLinkStyle, handleImageError]
  );

  useExternalImageDrop({
    getView: () => editorRef.current?.getView() ?? null,
    onDropImages: handleDropImages,
    enabled: viewMode !== "read" && currentNoteId !== SETTINGS_TAB_ID && !isHtmlCurrent,
  });

  // Get dirty state from store (persists across tab switches)
  const hasUnsavedChanges = isNoteDirty(currentNoteId);
  const isAutoSave = saveMode === "auto";
  const recoveredDraft = currentNoteId ? getRecoveredDraft(currentNoteId) : null;

  // Function to find all matches in the text
  const findAllMatches = useCallback(
    (query) => {
      if (!query) return [];

      const matches = [];
      const content = (
        editorRef.current?.getView()?.state.doc.toString() ?? readText()
      ).toLowerCase();
      const searchTerm = query.toLowerCase();
      let index = 0;

      while ((index = content.indexOf(searchTerm, index)) !== -1) {
        matches.push({
          start: index,
          end: index + query.length,
        });
        index += 1;
      }

      return matches;
    },
    [readText]
  );

  // Function to scroll to and highlight a specific match
  const scrollToMatch = useCallback(
    (matchIndex) => {
      if (!editorRef.current || matchIndex < 0 || matchIndex >= searchMatches.length) return;

      const match = searchMatches[matchIndex];
      const view = editorRef.current.getView();
      if (!view) return;

      // Set selection and scroll into view
      view.dispatch({
        selection: { anchor: match.start, head: match.end },
        scrollIntoView: true,
      });
      view.focus();
    },
    [searchMatches]
  );

  // Enhanced search function that finds all matches
  const scrollToAndHighlight = useCallback(
    (query) => {
      if (!query || !editorRef.current) {
        // Clear search
        setSearchMatches([]);
        setCurrentMatchIndex(0);
        return;
      }

      // Find all matches
      const matches = findAllMatches(query);

      if (matches.length === 0) return;

      // Update state
      setSearchMatches(matches);
      setCurrentMatchIndex(0);

      // Scroll to first match
      const view = editorRef.current.getView();
      if (!view) return;

      const match = matches[0];
      view.dispatch({
        selection: { anchor: match.start, head: match.end },
        scrollIntoView: true,
      });
      view.focus();
    },
    [findAllMatches]
  );

  // Navigate to next match
  const nextMatch = useCallback(() => {
    if (searchMatches.length === 0) return;
    const nextIndex = (currentMatchIndex + 1) % searchMatches.length;
    setCurrentMatchIndex(nextIndex);
    scrollToMatch(nextIndex);
  }, [searchMatches, currentMatchIndex, scrollToMatch]);

  // Navigate to previous match
  const previousMatch = useCallback(() => {
    if (searchMatches.length === 0) return;
    const prevIndex = currentMatchIndex === 0 ? searchMatches.length - 1 : currentMatchIndex - 1;
    setCurrentMatchIndex(prevIndex);
    scrollToMatch(prevIndex);
  }, [searchMatches, currentMatchIndex, scrollToMatch]);

  // Clear search
  const clearSearch = useCallback(() => {
    setSearchMatches([]);
    setCurrentMatchIndex(0);
    if (editorRef.current) {
      const view = editorRef.current.getView();
      if (view) {
        const pos = view.state.selection.main.from;
        view.dispatch({
          selection: { anchor: pos },
        });
      }
    }
  }, []);

  // Cleanup highlight timeout on unmount
  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current) {
        clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);

  // Keyboard shortcuts for search navigation
  useEffect(() => {
    if (searchMatches.length === 0) return;

    const handleKeyDown = (e) => {
      // Only handle when editor is focused
      if (!document.activeElement?.closest(".codemirror-wrapper")) return;

      // F3 or Cmd/Ctrl+G for next match
      if (e.key === "F3" || ((e.metaKey || e.ctrlKey) && e.key === "g" && !e.shiftKey)) {
        e.preventDefault();
        nextMatch();
      }
      // Shift+F3 or Cmd/Ctrl+Shift+G for previous match
      else if (
        (e.key === "F3" && e.shiftKey) ||
        ((e.metaKey || e.ctrlKey) && e.key === "g" && e.shiftKey)
      ) {
        e.preventDefault();
        previousMatch();
      }
      // Escape to clear search
      else if (e.key === "Escape") {
        e.preventDefault();
        clearSearch();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [searchMatches, nextMatch, previousMatch, clearSearch]);

  useEffect(() => {
    const leaving = source.noteId;
    if (leaving && takeNoteRename(leaving, currentNoteId)) {
      // The same note under a new name or path. The editor keeps what it holds,
      // which can be ahead of the store by the last few letters.
      const position = readingPositions.get(leaving);
      if (position) rememberPosition(currentNoteId, position);
      setSource((prev) => ({ ...prev, noteId: currentNoteId, renamedFrom: leaving }));
      if (updateTimerRef.current) clearTimeout(updateTimerRef.current);
      updateTimerRef.current = null;
      localEditPendingRef.current = false;
      localEditNoteIdRef.current = null;
      // An HTML document has an editor of its own; the copy held here is old.
      const note = getCurrentNote();
      if (isHtmlDocument(note)) loadText(note.content || "", currentNoteId);
      else if (readText() !== (note?.content || "")) scheduleTextSync();
      return;
    }

    // Another note. Letters typed in the last moment belong to the one being
    // left, whichever way it was left.
    const unsent = localEditPendingRef.current ? localEditNoteIdRef.current : null;
    if (unsent && unsent !== currentNoteId) updateNote(unsent, readText());
    if (updateTimerRef.current) {
      clearTimeout(updateTimerRef.current);
      updateTimerRef.current = null;
    }
    localEditPendingRef.current = false;
    localEditNoteIdRef.current = null;

    const currentNote = getCurrentNote();

    loadText(currentNote?.content || "", currentNoteId);
    // Note: dirty state is tracked in the store, not locally
  }, [currentNoteId]); // CRITICAL: Only depend on currentNoteId, not getCurrentNote

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (updateTimerRef.current) {
        clearTimeout(updateTimerRef.current);
      }
      if (savedIndicatorTimerRef.current) {
        clearTimeout(savedIndicatorTimerRef.current);
      }
    };
  }, []);

  // Vim mode status callback handler (deduplicated so unchanged mode never triggers re-render)
  const handleVimModeChange = useCallback((vimStatus) => {
    setVimModeStatus((prev) =>
      prev.mode === vimStatus.mode && prev.keyBuffer === vimStatus.keyBuffer ? prev : vimStatus
    );
  }, []);

  const flushPendingNoteUpdate = useCallback(
    (noteId = currentNoteId, content = readText()) => {
      if (!noteId) return;

      if (updateTimerRef.current) {
        clearTimeout(updateTimerRef.current);
        updateTimerRef.current = null;
      }

      if (localEditPendingRef.current && localEditNoteIdRef.current === noteId) {
        updateNote(noteId, content);
        localEditPendingRef.current = false;
        localEditNoteIdRef.current = null;
      }
    },
    [currentNoteId, updateNote, readText]
  );

  // The store writes notes on its own schedule and from places this component
  // cannot see (leaving the window, closing a tab, quitting). Any of those can
  // land between a keystroke and the debounce that pushes it into the store, so
  // the store is handed a way to drain that gap before it writes.
  useEffect(() => registerPendingEditFlusher(flushPendingNoteUpdate), [flushPendingNoteUpdate]);

  // Manual save function
  const handleSave = useCallback(async () => {
    if (htmlEditorRef.current && isHtmlCurrent) {
      await htmlEditorRef.current.save();
      return;
    }
    if (!currentNoteId || isSaving) return;

    const currentNote = getCurrentNote();
    const latestMarkdown = readText();

    // Unsaved scratch buffer → Save-As (pick a path), then it becomes a real file.
    if (!currentNote?.filePath) {
      flushPendingNoteUpdate(currentNoteId, latestMarkdown);
      setIsSaving(true);
      try {
        const savedPath = await saveMarkdownFile(latestMarkdown, null);
        if (savedPath) {
          updateNotePath(currentNoteId, savedPath);
          setShowSavedIndicator(true);
          if (savedIndicatorTimerRef.current) clearTimeout(savedIndicatorTimerRef.current);
          savedIndicatorTimerRef.current = setTimeout(() => setShowSavedIndicator(false), 2000);
          addNotification("Note saved", "success");
        }
      } catch (error) {
        console.error("Save failed:", error);
        addNotification(`Failed to save: ${error.message}`, "error");
      } finally {
        setIsSaving(false);
      }
      return;
    }

    setIsSaving(true);
    try {
      flushPendingNoteUpdate(currentNoteId, latestMarkdown);
      await saveCurrentNoteToDisk();
      // Note: dirty state is cleared in the store by saveCurrentNoteToDisk

      // Show "Saved" indicator
      setShowSavedIndicator(true);
      if (savedIndicatorTimerRef.current) {
        clearTimeout(savedIndicatorTimerRef.current);
      }
      savedIndicatorTimerRef.current = setTimeout(() => {
        setShowSavedIndicator(false);
      }, 2000);

      addNotification("Note saved successfully", "success");
    } catch (error) {
      console.error("Save failed:", error);
      addNotification(`Failed to save: ${error.message}`, "error");
    } finally {
      setIsSaving(false);
    }
  }, [
    currentNoteId,
    isSaving,
    getCurrentNote,
    flushPendingNoteUpdate,
    saveCurrentNoteToDisk,
    updateNotePath,
    addNotification,
    isHtmlCurrent,
    readText,
  ]);

  // The write itself is scheduled by the store (see `scheduleAutoSave`), which
  // outlives this component — switching notes must not cancel a pending save.
  // All that is left here is the acknowledgement: a quiet "Saved" as the note
  // goes clean, so auto-save is observable without being noisy.
  const wasDirtyRef = useRef(false);
  useEffect(() => {
    if (!isAutoSave) {
      wasDirtyRef.current = hasUnsavedChanges;
      return;
    }
    if (wasDirtyRef.current && !hasUnsavedChanges) {
      setShowSavedIndicator(true);
      if (savedIndicatorTimerRef.current) clearTimeout(savedIndicatorTimerRef.current);
      savedIndicatorTimerRef.current = setTimeout(() => setShowSavedIndicator(false), 1500);
    }
    wasDirtyRef.current = hasUnsavedChanges;
  }, [hasUnsavedChanges, isAutoSave]);

  // A failed write leaves the note dirty and its draft cached, so nothing is
  // lost — but in auto mode there is no Save button to go red, so the store
  // parks the error here and it is surfaced once.
  useEffect(() => {
    if (!saveError) return;
    addNotification(`Could not save to disk: ${saveError.message}`, "error");
    clearSaveError();
  }, [saveError, addNotification, clearSaveError]);

  const handleDiscardRecoveredDraft = useCallback(() => {
    if (!currentNoteId) return;
    discardRecoveredDraft(currentNoteId);
    addNotification("Recovered draft dismissed", "info");
  }, [currentNoteId, discardRecoveredDraft, addNotification]);

  // Keyboard shortcut for save (Ctrl+S / Cmd+S)
  useEffect(() => {
    // An HTML document's editor binds its own (it flushes in-place edits first).
    if (isHtmlCurrent) return undefined;
    const handleKeyDown = (e) => {
      // Check for Ctrl+S (Windows/Linux) or Cmd+S (Mac)
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        handleSave();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleSave, isHtmlCurrent]);

  // Expose methods to parent
  useImperativeHandle(
    ref,
    () => ({
      setViewMode,
      scrollToAndHighlight,
      handleSave,
      handleExport: () =>
        isHtmlCurrent && htmlEditorRef.current
          ? htmlEditorRef.current.openExport()
          : setShowExportModal(true),
      nextMatch,
      previousMatch,
      clearSearch,
      runTextCommand: (name) => {
        const view = editorRef.current?.getView();
        if (!view) {
          addNotification("Switch to Source or Live to edit this note.", "info");
          return;
        }
        if (name === "flipDirection") flipDirection(view);
        if (name === "tidyPersian") {
          addNotification(
            tidyPersianText(view) ? "Persian text tidied. ⌘Z brings it back." : "Nothing to tidy.",
            "info",
            2400
          );
        }
        view.focus();
      },
    }),
    [
      setViewMode,
      scrollToAndHighlight,
      handleSave,
      nextMatch,
      previousMatch,
      clearSearch,
      isHtmlCurrent,
    ]
  );

  // Everything a keystroke costs outside the editor: a note of where to read
  // the text, and one timer. The store, the outline and the counts follow when
  // typing pauses.
  const scheduleTextSync = useCallback(() => {
    localEditPendingRef.current = true;
    localEditNoteIdRef.current = currentNoteId;
    if (updateTimerRef.current) clearTimeout(updateTimerRef.current);
    updateTimerRef.current = setTimeout(() => {
      updateTimerRef.current = null;
      const text = readText();
      setDebouncedMarkdown(text);
      if (!currentNoteId || localEditNoteIdRef.current !== currentNoteId) return;
      updateNote(currentNoteId, text);
      localEditPendingRef.current = false;
      localEditNoteIdRef.current = null;
    }, 300);
  }, [currentNoteId, readText, updateNote]);

  const handleDocChange = useCallback(
    (read) => {
      textRef.current.read = read;
      scheduleTextSync();
    },
    [scheduleTextSync]
  );

  const handlePropertiesApply = useCallback(
    async (nextMarkdown) => {
      if (!currentNoteId) return;

      loadText(nextMarkdown);
      updateNote(currentNoteId, nextMarkdown);
      localEditPendingRef.current = false;
      localEditNoteIdRef.current = null;
      if (updateTimerRef.current) {
        clearTimeout(updateTimerRef.current);
        updateTimerRef.current = null;
      }

      const note = getCurrentNote();
      if (!note?.filePath) {
        setShowProperties(false);
        addNotification("Properties updated. Save is unavailable for this note.", "info");
        return;
      }

      setIsSaving(true);
      try {
        await saveCurrentNoteToDisk();
        setShowSavedIndicator(true);
        if (savedIndicatorTimerRef.current) {
          clearTimeout(savedIndicatorTimerRef.current);
        }
        savedIndicatorTimerRef.current = setTimeout(() => {
          setShowSavedIndicator(false);
        }, 2000);
        setShowProperties(false);
        addNotification("Properties saved", "success");
      } catch (error) {
        console.error("Failed to save properties:", error);
        addNotification(`Properties updated but save failed: ${error.message}`, "error");
      } finally {
        setIsSaving(false);
      }
    },
    [currentNoteId, updateNote, getCurrentNote, saveCurrentNoteToDisk, addNotification, loadText]
  );

  const insertMarkdown = (before, after = "", placeholder = "") => {
    if (!editorRef.current) return;

    const view = editorRef.current.getView();
    if (!view) return;

    toggleFormat(view, { before, after, placeholder });
    view.focus();
  };

  // Effective text direction: per-note frontmatter (`dir: rtl` / `rtl: true`) overrides global setting.
  const effectiveTextDirection = useMemo(() => {
    const props = getNoteProperties(debouncedMarkdown);
    return resolvePropertiesDirection(props) || globalTextDirection || "auto";
  }, [debouncedMarkdown, globalTextDirection]);

  // Read mode's page. What is being read is on it before the browser paints;
  // the rest of a long note follows a piece a frame, downwards first and then
  // up, with the scroll position held while the page grows above it.
  const previewRef = useRef(null);
  const previewJobRef = useRef(null);

  const insertPiece = useCallback((index) => {
    const job = previewJobRef.current;
    if (!job || !job.missing.delete(index)) return;
    const pane = previewPaneRef.current;
    const piece = job.render(index);
    for (const box of piece.querySelectorAll(TASK_BOX)) {
      box.disabled = false;
    }
    const diagrams = piece.querySelectorAll(".mermaid");
    // Growing the page above the reader pushes what they are reading down.
    // Newer WebKit corrects for that by itself, so the pane opts out of it
    // (`overflow-anchor`) and the correction is made here, once.
    const anchor = index < job.first && pane ? job.marks[job.first] : null;
    const topOf = (mark) => mark.previousElementSibling?.getBoundingClientRect().top ?? 0;
    const before = anchor ? topOf(anchor) : 0;
    job.marks[index].before(piece);
    if (anchor) pane.scrollTop += topOf(anchor) - before;
    if (diagrams.length > 0) renderDiagrams(diagrams);
  }, []);

  /** Put the whole note on the page now, for a jump to somewhere in it. */
  const finishPreview = useCallback(() => {
    const job = previewJobRef.current;
    if (!job) return;
    for (const index of [...job.missing]) insertPiece(index);
  }, [insertPiece]);

  useLayoutEffect(() => {
    const container = previewRef.current;
    const pane = previewPaneRef.current;
    if (viewMode !== "read" || !container || !pane) return;
    // The text itself, not the copy that follows it after a pause: someone who
    // types and turns to Read at once wants to read what they typed.
    const text = readText();
    const key = [source.noteId, currentNoteFilePath, rootFolderPath, effectiveTextDirection].join(
      "\u0000"
    );
    const running = previewJobRef.current;
    // The page already says this: a task ticked on it, or an unrelated render.
    if (running?.container === container && running.key === key) {
      if (running.text === text) return;
    }
    if (running) cancelAnimationFrame(running.frame);

    try {
      const saved = readingPositions.get(source.noteId);
      const line = saved?.top > 0 ? saved.line : 1;
      const { pieces, render } = startMarkdownRender(text, {
        textDirection: effectiveTextDirection,
        pieceSize: PIECE_SIZE,
        taskLines: true,
      });
      let first = 0;
      while (first < pieces.length - 1 && pieces[first + 1].line <= line) first += 1;
      const marks = pieces.map(() => document.createComment(""));
      container.replaceChildren(...marks);
      const job = {
        container,
        key,
        text,
        render,
        marks,
        first,
        missing: new Set(pieces.keys()),
        frame: 0,
      };
      previewJobRef.current = job;
      insertPiece(first);
      if (first + 1 < pieces.length) insertPiece(first + 1);

      if (line > 1) {
        const last = pieces[first + 2]?.line ?? countLines(text);
        const landmarks = landmarksOf(container, last);
        landmarks[0].line = pieces[first].line;
        const y = interpolate(landmarks, "line", "y", line);
        pane.scrollTop +=
          container.getBoundingClientRect().top + y - pane.getBoundingClientRect().top;
      } else {
        pane.scrollTop = 0;
      }

      const step = () => {
        if (previewJobRef.current !== job) return;
        const rest = [...job.missing];
        const next = rest.find((index) => index > first) ?? rest[rest.length - 1];
        if (next === undefined) return;
        insertPiece(next);
        job.frame = requestAnimationFrame(step);
      };
      job.frame = requestAnimationFrame(step);
    } catch (error) {
      console.error("Markdown rendering error:", error);
      container.textContent = "This note could not be rendered.";
    }
    // `currentNoteFilePath` is a dependency because it decides what a relative
    // image path resolves to, even when the markdown itself is unchanged.
  }, [
    viewMode,
    debouncedMarkdown,
    source.noteId,
    currentNoteFilePath,
    rootFolderPath,
    effectiveTextDirection,
    insertPiece,
    readText,
  ]);

  // A layout effect, so that leaving Read mode ends its job before a new visit
  // starts another. An ordinary effect cleans up after that, and ended the new
  // one instead.
  useLayoutEffect(
    () => () => {
      cancelAnimationFrame(previewJobRef.current?.frame);
      previewJobRef.current = null;
    },
    [viewMode]
  );

  const previewDirection = useMemo(
    () =>
      effectiveTextDirection === "auto"
        ? (detectDocumentDirection(debouncedMarkdown) ?? "ltr")
        : effectiveTextDirection,
    [debouncedMarkdown, effectiveTextDirection]
  );

  // Memoize status bar calculations - zero-allocation word counter
  const statusBarStats = useMemo(() => {
    const text = debouncedMarkdown || "";
    const wordCount = countWords(text);
    const paragraphs = text.split(/\n{2,}/).filter((block) => block.trim().length > 0);
    return {
      wordCount,
      charCount: text.length,
      paragraphCount: paragraphs.length,
      readTime: Math.ceil(wordCount / 200),
    };
  }, [debouncedMarkdown]);

  // Ticking a task in Read mode writes it back to the note.
  const handlePreviewChange = useCallback(
    (event) => {
      const box = event.target;
      if (!box?.matches?.(TASK_BOX)) return;
      const text = readText();
      const next = toggleTaskAt(text, Number(box.dataset.taskLine), box.checked);
      if (next === text) return;
      // The page already shows the tick, so there is nothing to draw again.
      if (previewJobRef.current) previewJobRef.current.text = next;
      loadText(next);
      scheduleTextSync();
    },
    [loadText, readText, scheduleTextSync]
  );

  // A native listener: React only reports changes of inputs it rendered.
  useEffect(() => {
    const container = previewRef.current;
    if (viewMode !== "read" || !container) return undefined;
    container.addEventListener("change", handlePreviewChange);
    return () => container.removeEventListener("change", handlePreviewChange);
  }, [viewMode, handlePreviewChange]);

  // Copy button on Read-mode code blocks. Live mode wires its own button inside
  // the widget (see `attachCodeChrome`), so this is scoped to the Read pane
  // rather than to the first `.markdown-preview` in the document — the live
  // widgets carry that class too, and this listener was landing on one of them.
  useEffect(() => {
    if (viewMode !== "read") return;
    const container = previewPaneRef.current;
    if (!container) return;

    const handleCopyClick = async (e) => {
      const btn = e.target.closest(".code-copy-btn");
      if (!btn) return;

      const code = btn.closest(".code-block-wrapper")?.querySelector("pre")?.textContent ?? "";
      if (!code) return;

      // `navigator.clipboard` is missing or blocked in parts of the WebView;
      // `copyText` falls back to the OS clipboard through Tauri.
      if (!(await copyText(code))) {
        addNotification("Could not reach the clipboard", "error");
        return;
      }

      const copyIcon = btn.querySelector(".copy-icon");
      const checkIcon = btn.querySelector(".check-icon");
      if (copyIcon && checkIcon) {
        copyIcon.style.display = "none";
        checkIcon.style.display = "block";
        setTimeout(() => {
          copyIcon.style.display = "block";
          checkIcon.style.display = "none";
        }, 2000);
      }
    };

    container.addEventListener("click", handleCopyClick);
    return () => container.removeEventListener("click", handleCopyClick);
  }, [viewMode, addNotification]);

  const scrollToSubpath = useCallback((subpath) => {
    if (!subpath) return;
    const isBlock = subpath.startsWith("^");
    const targetId = isBlock ? `block-${subpath.slice(1)}` : slugify(subpath);

    // Try Read preview DOM first
    finishPreview();
    const previewContainer = previewRef.current;
    if (previewContainer && targetId) {
      const el = previewContainer.querySelector(`#${CSS.escape(targetId)}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }

    // Try CodeMirror editor (Live / Source mode)
    const view = editorRef.current?.getView?.();
    if (!view) return;
    const text = view.state.doc.toString();
    if (isBlock) {
      const needle = subpath;
      const idx = text.indexOf(needle);
      if (idx >= 0) {
        editorRef.current.scrollToPosition(idx);
      }
      return;
    }
    const headings = parseHeadings(text);
    const match = headings.find((h) => h.id === targetId);
    if (match) {
      const lineObj = view.state.doc.line(Math.min(match.line, view.state.doc.lines));
      editorRef.current.scrollToPosition(lineObj.from);
    }
  }, []);

  const navigateWikiLink = useCallback(
    (rawTarget) => {
      if (!rawTarget) return;
      const hashIdx = rawTarget.indexOf("#");
      const noteTarget = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).trim();
      const subpath = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).trim() : "";

      // Same-note heading or block link: `[[#Heading]]` / `[[#^block-id]]`
      if (!noteTarget && subpath) {
        scrollToSubpath(subpath);
        return;
      }

      const existing = findNoteByLinkTarget(noteTarget);
      if (existing) {
        selectNote(existing.id);
        if (subpath) {
          setTimeout(() => scrollToSubpath(subpath), 180);
        }
        return;
      }

      if (!rootFolderPath) {
        addNotification("Open or create a workspace folder before creating linked notes.", "info");
        return;
      }

      setPendingNoteName(noteTarget);
      setShowCreateNoteModal(true);
    },
    [findNoteByLinkTarget, rootFolderPath, selectNote, addNotification, scrollToSubpath]
  );

  // Any address a note links to. The web opens in the browser, another note in
  // a tab; nothing ever navigates this window, which is the app.
  const followHref = useCallback(
    (href) => {
      if (!href) return;
      if (isExternalUrl(href)) {
        openExternalUrl(href).catch((error) =>
          addNotification(`Could not open the link: ${error?.message || error}`, "error")
        );
        return;
      }
      if (href.startsWith("#")) {
        scrollToSubpath(href.slice(1));
        return;
      }
      const { items } = useNotesStore.getState();
      const target = resolveNoteHref(href, {
        notePath: currentNoteFilePath,
        rootFolderPath,
        items,
      });
      if (target) selectNote(target.id);
      else addNotification(`“${decodeURI(href)}” is not in this vault.`, "info");
    },
    [addNotification, currentNoteFilePath, rootFolderPath, scrollToSubpath, selectNote]
  );

  const handlePreviewClick = useCallback(
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      // Clicking an inline #tag pill toggles that tag filter in the sidebar
      const tagLink = target.closest("a.md-tag[data-tag]");
      if (tagLink) {
        event.preventDefault();
        event.stopPropagation();
        const tag = tagLink.getAttribute("data-tag");
        if (tag) {
          useNotesStore.getState().toggleTagFilter?.(tag.toLowerCase());
        }
        return;
      }

      // Handle anchor links (e.g., [Text](#heading-id)) — scroll preview to heading
      const anchorLink = target.closest('a[href^="#"]');
      if (anchorLink && !anchorLink.hasAttribute("data-wikilink-target")) {
        event.preventDefault();
        event.stopPropagation();
        const targetId = anchorLink.getAttribute("href").substring(1);
        if (targetId) {
          finishPreview();
          const previewContainer = target.closest(".markdown-preview");
          const targetElement = previewContainer?.querySelector(`#${CSS.escape(targetId)}`);
          if (targetElement) {
            targetElement.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }
        return;
      }

      const plainLink = target.closest("[href]:not([data-wikilink-target])");
      if (plainLink) {
        event.preventDefault();
        event.stopPropagation();
        followHref(plainLink.getAttribute("href"));
        return;
      }

      const anchor = target.closest("a[data-wikilink-target]");
      if (!anchor) return;

      event.preventDefault();
      event.stopPropagation();

      const linkTarget = anchor.getAttribute("data-wikilink-target");
      navigateWikiLink(linkTarget);
    },
    [navigateWikiLink, followHref]
  );

  const handleCreateNoteFromLink = useCallback(
    async (noteName) => {
      try {
        const newId = await createNote(null, null, noteName);
        if (newId) {
          selectNote(newId);
          addNotification(`Note "${noteName}" created successfully`, "success");
        }
      } catch (error) {
        console.error("Failed to create note from link:", error);
        if (/workspace/i.test(error.message)) {
          setShowWorkspaceModal(true);
        } else {
          addNotification(`Failed to create note: ${error.message}`, "error");
        }
      }
    },
    [createNote, selectNote, addNotification, setShowWorkspaceModal]
  );

  // Handle TOC header click - scroll to line in editor and preview
  const handleTOCHeaderClick = useCallback(
    (header) => {
      // Scroll editor to the header line
      if (editorRef.current) {
        const doc = editorRef.current.getView()?.state.doc;
        const position = doc ? doc.line(Math.min(Math.max(1, header.line), doc.lines)).from : 0;
        editorRef.current.scrollToPosition(position);
      }

      // Also scroll preview to the heading anchor if visible
      if (viewMode === "read") {
        finishPreview();
        const previewContainer = previewRef.current;
        if (previewContainer && header.id) {
          const targetElement = previewContainer.querySelector(`#${CSS.escape(header.id)}`);
          if (targetElement) {
            targetElement.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }
      }
    },
    [viewMode, readText, finishPreview]
  );

  // The line at the top of the pane, for the outline and for coming back to it.
  // Source/Live ask CodeMirror; Read places it between the headings around it.
  const lineAtTop = useCallback(() => {
    const pane = viewMode === "read" ? previewPaneRef.current : editorPaneRef.current;
    if (!pane) return null;
    const rect = pane.getBoundingClientRect();

    if (viewMode === "read") {
      const container = previewRef.current;
      if (!container) return null;
      const y = rect.top + 10 - container.getBoundingClientRect().top;
      const marks = landmarksOf(container, countLines(readText()));
      const above = marks.slice(1, -1).filter((mark) => mark.y <= y);
      return {
        heading: above[above.length - 1]?.line ?? 1,
        line: Math.round(interpolate(marks, "y", "line", y)),
      };
    }

    const view = editorRef.current?.getView?.();
    if (!view) return null;
    const block = view.lineBlockAtHeight(rect.top + 6 - view.documentTop);
    const { number } = view.state.doc.lineAt(block.from);
    return { heading: number, line: number };
  }, [viewMode, readText]);

  useEffect(() => {
    const pane = viewMode === "read" ? previewPaneRef.current : editorPaneRef.current;
    if (!pane) return undefined;

    let frame = null;
    const measure = () => {
      frame = null;
      const at = lineAtTop();
      if (!at) return;
      setOutlineLine(at.heading);
      rememberPosition(source.noteId, { mode: viewMode, top: pane.scrollTop, line: at.line });
    };
    const onScroll = () => {
      if (frame === null) frame = requestAnimationFrame(measure);
    };
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      pane.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [viewMode, focusMode, source.noteId, lineAtTop]);

  // Opening a note, or changing how it is shown, returns to where it was being
  // read. A note opened for the first time starts at its top. (Read mode does
  // its half where it builds the page.)
  useLayoutEffect(() => {
    const saved = readingPositions.get(source.noteId);
    setOutlineLine(saved?.line ?? 1);
    if (viewMode === "read") return;
    const pane = editorPaneRef.current;
    if (!pane) return;
    const view = editorRef.current?.getView?.();
    if (!saved || saved.top <= 0 || !view) {
      pane.scrollTop = 0;
      return;
    }
    const { doc } = view.state;
    const { from } = doc.line(Math.min(Math.max(1, saved.line), doc.lines));
    view.dispatch({ effects: EditorView.scrollIntoView(from, { y: "start", yMargin: 6 }) });
  }, [source.noteId, viewMode]);

  const currentNote = getCurrentNote();

  // The folders between the workspace root and the note, for the path in the
  // status line. Deep notes keep only the last two, so the line never wraps.
  const noteFolders = (() => {
    const file = currentNote?.filePath?.replace(/\\/g, "/");
    const root = rootFolderPath?.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!file || !root || !file.startsWith(`${root}/`)) return [];
    const folders = file
      .slice(root.length + 1)
      .split("/")
      .slice(0, -1);
    return folders.length > 2 ? ["…", ...folders.slice(-2)] : folders;
  })();

  // Page header chrome (emoji + title + tags) derived from frontmatter / content
  // Sync editor content when external actions (e.g. Tag Manager / restore) update the current note.
  useEffect(() => {
    const hasPendingLocalEdit =
      localEditPendingRef.current && localEditNoteIdRef.current === currentNoteId;
    if (!currentNote || hasUnsavedChanges || hasPendingLocalEdit) return;
    const nextContent = currentNote.content || "";
    if (source.noteId === currentNoteId && nextContent !== readText()) loadText(nextContent);
  }, [currentNoteId, currentNote, hasUnsavedChanges, source.noteId, readText, loadText]);

  // Check if we're viewing the settings tab
  if (currentNoteId === SETTINGS_TAB_ID) {
    return (
      <Suspense
        fallback={
          <LoadingState label="Loading settings" className="h-full bg-bg-editor px-10 py-12">
            <div className="mx-auto max-w-3xl">
              <SkeletonLines count={5} />
            </div>
          </LoadingState>
        }
      >
        <SettingsPage
          onOpenKeymapsModal={onOpenKeymapsModal}
          initialSection={initialSettingsSection}
        />
      </Suspense>
    );
  }

  if (!currentNote) {
    return (
      <Suspense
        fallback={
          <LoadingState label="Loading Home" className="h-full bg-bg-editor px-10 py-12">
            <Skeleton className="mb-8 h-7 w-48" />
            <SkeletonCards count={8} />
          </LoadingState>
        }
      >
        <WorkspaceDashboard />
      </Suspense>
    );
  }

  if (isHtmlDocument(currentNote)) {
    return (
      <HtmlDocumentEditor
        key={currentNote.id}
        ref={htmlEditorRef}
        note={currentNote}
        focusMode={focusMode}
      />
    );
  }

  // A segmented control: a 2px-inset track in the hover tint, 28px segments,
  // the active one raised on the sheet colour with a hairline ring. The thumb's
  // radius is the track's minus the inset, so the two curves stay concentric.
  const viewModeControl = (
    <div
      className="flex items-center gap-0.5 rounded-control bg-item-hover p-0.5 shrink-0"
      role="group"
      aria-label="Editor view mode"
    >
      {VIEW_MODE_OPTIONS.map((m) => {
        const active = viewMode === m.id;
        return (
          <button
            key={m.id}
            onClick={() => setViewMode(m.id)}
            aria-pressed={active}
            aria-label={`Switch to ${m.label} view`}
            className={`flex h-7 items-center gap-1.5 rounded-[calc(var(--radius-control)-2px)] px-3 text-[12.5px] transition-[background-color,color] duration-140 ${
              active
                ? "bg-item-active font-semibold text-text-primary shadow-[0_0_0_1px_var(--color-border)]"
                : "font-medium text-text-secondary hover:text-text-primary"
            }`}
            title={`${m.label} view`}
          >
            <svg
              className="h-3.5 w-3.5 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d={m.icon} />
            </svg>
            {m.label}
          </button>
        );
      })}
    </div>
  );

  const mod = navigator.platform.includes("Mac") ? "⌘" : "Ctrl";
  const actionMenuItems = [
    {
      id: "save",
      label: isSaving ? "Saving…" : isAutoSave ? "Save now" : "Save",
      shortcut: `${mod}S`,
      disabled: isSaving || !currentNote.filePath,
      title: currentNote.filePath
        ? isAutoSave
          ? "This note saves itself — this writes it immediately"
          : "Save this note"
        : "This note has no file path yet",
      iconPath:
        "M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4",
      onSelect: handleSave,
    },
    {
      id: "properties",
      label: "Note properties",
      active: showProperties,
      iconPath: "M9 12h6m-6 4h6M8 4h8l4 4v12a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h2z",
      onSelect: () => setShowProperties((v) => !v),
    },
    currentNote.filePath && {
      id: "history",
      label: "Note history",
      iconPath: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
      onSelect: () => setShowHistoryModal(true),
    },
    {
      id: "export",
      label: "Export…",
      iconPath: "M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4",
      onSelect: () => setShowExportModal(true),
    },
  ];

  return (
    <div className="h-full flex flex-col overflow-hidden bg-bg-editor">
      {/* No header row of its own: the view switch and the ⋯ menu sit in the
          title bar beside the tabs (portalled into its trailing slot), and the
          note's path moved down into the status line. The page starts right
          under the tabs. */}
      {titlebarSlot &&
        !focusMode &&
        createPortal(
          <div className="flex items-center gap-2">
            {viewModeControl}
            <EditorActionsMenu items={actionMenuItems} />
          </div>,
          titlebarSlot
        )}

      {recoveredDraft && (
        <div
          className="flex items-center gap-3 bg-accent-dim px-5 py-2 shrink-0"
          role="status"
          aria-live="polite"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent">
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              viewBox="0 0 24 24"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 8v4l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />
            </svg>
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] text-text-primary">
            <span className="font-medium">Unsaved draft recovered</span>
            {recoveredDraft.savedAt && (
              <span className="ms-2 text-text-muted">
                from {new Date(recoveredDraft.savedAt).toLocaleString()}
              </span>
            )}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={handleDiscardRecoveredDraft}
              className="rounded-full px-3 py-1 text-[12px] font-medium text-text-secondary transition-colors hover:bg-item-hover hover:text-text-primary"
            >
              Discard
            </button>
            <button
              onClick={() => {
                if (currentNoteId)
                  saveCurrentNoteToDisk()
                    .then(() => addNotification("Recovered draft saved", "success"))
                    .catch(() => {});
              }}
              className="rounded-full bg-accent px-3 py-1 text-[12px] font-semibold text-white transition-colors hover:bg-accent-hover"
            >
              Save draft
            </button>
          </div>
        </div>
      )}

      {/* Content Area */}
      <div
        ref={contentAreaRef}
        className="flex-1 min-h-0 overflow-hidden relative editor-container"
      >
        <LinkPreview containerRef={contentAreaRef} onOpen={navigateWikiLink} />
        {/* Centered, single-column measure — no bordered card, so the editor
            gets the room. Source/Live/Read all share one calm column. */}
        <div
          className={`h-full ${focusMode ? "flex justify-center" : "mx-auto w-full"}`}
          style={{ "--editor-measure": measure, maxWidth: focusMode ? undefined : measure }}
        >
          <div
            className={`h-full flex overflow-hidden ${focusMode ? "w-full justify-center" : ""}`}
          >
            {showProperties && (
              <Suspense fallback={null}>
                <NotePropertiesPanel
                  markdown={debouncedMarkdown}
                  onApply={handlePropertiesApply}
                  onClose={() => setShowProperties(false)}
                />
              </Suspense>
            )}

            {/* Editor — Source (raw) or Live (inline preview) */}
            {(viewMode === "source" || viewMode === "live") && (
              <EditorScrollFade
                ref={editorPaneRef}
                enabled={!focusMode}
                className={focusMode ? "max-w-3xl mx-auto" : ""}
                overlay={
                  /* Find results sit *outside* the faded scroller — pinned to
                     its top edge, they would otherwise dissolve into the top
                     gradient along with the text behind them. */
                  searchMatches.length > 0 ? (
                    <div
                      className="glass-panel absolute top-4 end-4 z-20 flex items-center gap-2 rounded-card ps-3 pe-1.5 py-1.5"
                      role="search"
                      aria-label="Find results controls"
                    >
                      <span
                        className="text-xs text-text-secondary font-medium"
                        role="status"
                        aria-live="polite"
                      >
                        {currentMatchIndex + 1} of {searchMatches.length}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          onClick={previousMatch}
                          className="grid h-6 w-6 place-items-center rounded-control hover:bg-item-hover transition-colors"
                          title="Previous match (Shift+Enter)"
                          aria-label="Go to previous search match"
                        >
                          <svg
                            className="w-4 h-4 text-text-secondary"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M5 15l7-7 7 7"
                            />
                          </svg>
                        </button>
                        <button
                          onClick={nextMatch}
                          className="grid h-6 w-6 place-items-center rounded-control hover:bg-item-hover transition-colors"
                          title="Next match (Enter)"
                          aria-label="Go to next search match"
                        >
                          <svg
                            className="w-4 h-4 text-text-secondary"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M19 9l-7 7-7-7"
                            />
                          </svg>
                        </button>
                      </div>
                      <div className="w-px h-4 bg-border mx-0.5" />
                      <button
                        onClick={clearSearch}
                        className="grid h-6 w-6 place-items-center rounded-control hover:bg-item-hover transition-colors"
                        title="Clear search (Esc)"
                        aria-label="Clear editor search"
                      >
                        <svg
                          className="w-4 h-4 text-text-secondary"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M6 18L18 6M6 6l12 12"
                          />
                        </svg>
                      </button>
                    </div>
                  ) : null
                }
              >
                <CodeMirrorEditor
                  ref={editorRef}
                  docKey={source.noteId}
                  docKeyWas={source.renamedFrom}
                  getValue={readText}
                  valueVersion={source.version}
                  onDocChange={handleDocChange}
                  lineSeparator={lineSeparator}
                  onVimModeChange={handleVimModeChange}
                  onSelectionChange={setSelection}
                  onNavigateWikiLink={navigateWikiLink}
                  onOpenExternal={followHref}
                  placeholder="Write markdown, select text to format, or press / for blocks…"
                  className={focusMode ? "w-full h-full" : "w-full"}
                  autoHeight={!focusMode}
                  enableLineNumbers={showLineNumbers && viewMode === "source"}
                  enableVimMode={vimMode}
                  vimVisualLineMotion={vimVisualLineMotion}
                  enableTypewriterMode={typewriterModeEnabled && focusMode}
                  enableLivePreview={viewMode === "live"}
                  editorSearchKeymap={keymaps.editorSearch}
                  formattingKeymaps={keymaps}
                  getNotes={getNotes}
                  getTags={getAllTags}
                  saveImage={handleSaveImage}
                  onImageError={handleImageError}
                  textDirection={effectiveTextDirection}
                  ariaLabel={`Markdown editor${currentNote?.name ? ` for ${currentNote.name}` : ""}`}
                />
              </EditorScrollFade>
            )}

            {/* Read — fully rendered, non-editable */}
            {viewMode === "read" && (
              <EditorScrollFade
                ref={previewPaneRef}
                className={`bg-bg-editor ${focusMode ? "max-w-3xl mx-auto" : ""}`}
              >
                {/* The 40vh tail matches `.cm-content` in theme.js, so the end
                    of a note can scroll to mid-window in Read mode too. The
                    top and side padding are Live mode's: its 4rem head room,
                    its 4.5rem heading gutter plus CodeMirror's own line
                    padding (6px / 2px), so switching Live ↔ Read leaves every
                    line exactly where it was. */}
                <div
                  className="w-full ps-[calc(4.5rem+6px)] pe-[calc(4.5rem+2px)] pt-16 pb-[40vh]"
                  onClick={handlePreviewClick}
                  role="region"
                  aria-label={`Markdown preview${currentNote?.name ? ` for ${currentNote.name}` : ""}`}
                >
                  <div ref={previewRef} className="markdown-preview" dir={previewDirection} />
                </div>
              </EditorScrollFade>
            )}
          </div>
        </div>

        {/* Outline — hairline ticks on the right edge, expanding on hover */}
        {!focusMode && (
          <OutlineRail
            markdown={debouncedMarkdown}
            activeLine={outlineLine}
            onSelect={handleTOCHeaderClick}
          />
        )}
      </div>

      {/* Notion-style selection formatting bubble */}
      {viewMode !== "read" && <SelectionToolbar selection={selection} onInsert={insertMarkdown} />}

      {/* Status line — 36px inside the sheet, no bar, no border, no fill.
          Where the note lives on the left (it used to be a header row of its
          own), what's in it and whether it's on disk on the right. */}
      {currentNote && !focusMode && (
        <div
          className="flex h-9 shrink-0 items-center justify-between gap-4 px-5 text-[12px] text-text-muted"
          role="status"
          aria-live="polite"
        >
          <span className="flex min-w-0 items-center gap-3">
            {vimMode && (
              <span
                className={`font-mono font-medium ${
                  vimModeStatus.mode === "insert"
                    ? "text-green-500"
                    : vimModeStatus.mode === "visual"
                      ? "text-blue-500"
                      : vimModeStatus.mode === "replace"
                        ? "text-amber-500"
                        : "text-accent"
                }`}
              >
                {vimModeStatus.mode.toUpperCase()}
              </span>
            )}
            <span className="flex min-w-0 items-center gap-1">
              {rootFolderPath && (
                <>
                  <button
                    onClick={() => selectNote(null)}
                    dir="auto"
                    className="-mx-1.5 shrink-0 truncate rounded-control px-1.5 py-1 transition-colors hover:bg-item-hover hover:text-text-primary max-w-[10rem]"
                    title="Workspace home"
                  >
                    {rootFolderPath.split("/").filter(Boolean).pop()}
                  </button>
                  {noteFolders.map((folder, index) => (
                    <span key={`${index}-${folder}`} className="flex min-w-0 items-center gap-1">
                      <span aria-hidden="true">/</span>
                      <span dir="auto" className="truncate max-w-[8rem]">
                        {folder}
                      </span>
                    </span>
                  ))}
                  <span aria-hidden="true">/</span>
                </>
              )}
              <span dir="auto" className="truncate font-medium text-text-secondary">
                {currentNote.name}
              </span>
              {/* In auto mode saving is not the user's problem, so the only
                  thing worth saying is the moment it lands — and only for a
                  note that has no file yet is there anything to warn about. In
                  manual mode the amber dot is still the whole save story. */}
              {(isAutoSave
                ? !currentNote.filePath
                : !currentNote.filePath || hasUnsavedChanges) && (
                <span
                  className="ms-1 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                  title={!currentNote.filePath ? "Not saved to disk yet" : "Unsaved changes"}
                />
              )}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-4 tabular-nums">
            {showSavedIndicator && <span className="animate-fade-in">Saved</span>}
            <span
              title={`${statusBarStats.charCount.toLocaleString()} characters · ${statusBarStats.paragraphCount.toLocaleString()} paragraphs`}
            >
              {statusBarStats.wordCount.toLocaleString()} words
            </span>
            <span>{statusBarStats.readTime.toLocaleString()} min read</span>
          </span>
        </div>
      )}

      {/* Create Note Modal */}
      <CreateNoteModal
        isOpen={showCreateNoteModal}
        onClose={() => setShowCreateNoteModal(false)}
        onConfirm={handleCreateNoteFromLink}
        noteName={pendingNoteName}
      />

      <Suspense fallback={null}>
        {showExportModal && (
          <ExportModal
            isOpen={showExportModal}
            onClose={() => setShowExportModal(false)}
            note={currentNote}
          />
        )}
        {showHistoryModal && (
          <NoteHistoryModal
            isOpen={showHistoryModal}
            onClose={() => setShowHistoryModal(false)}
            note={currentNote}
            onRestore={(content) => {
              if (!currentNoteId) return;
              updateNote(currentNoteId, content);
              loadText(content);
              setShowHistoryModal(false);
              addNotification("Restored snapshot into editor", "success");
            }}
          />
        )}
      </Suspense>
    </div>
  );
});

MarkdownEditor.displayName = "MarkdownEditor";

export default MarkdownEditor;
