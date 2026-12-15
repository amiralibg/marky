import {
  useState,
  useEffect,
  useCallback,
  forwardRef,
  useImperativeHandle,
  useRef,
  useMemo,
  lazy,
  Suspense,
} from "react";
import { createPortal } from "react-dom";
import CreateNoteModal from "../modals/CreateNoteModal";
import CodeMirrorEditor from "./CodeMirrorEditor";
import SelectionToolbar from "./SelectionToolbar";
import OutlineRail from "./OutlineRail";
import EditorScrollFade from "./EditorScrollFade";
import EditorActionsMenu from "./EditorActionsMenu";
import HtmlDocumentEditor from "./HtmlDocumentEditor";
import { isHtmlDocument } from "../../utils/documentKind";
import useNotesStore, { SETTINGS_TAB_ID, registerPendingEditFlusher } from "../../store/notesStore";
import useUIStore from "../../store/uiStore";
import useSettingsStore, { editorWidthValue, normalizeViewMode } from "../../store/settingsStore";
import { renderMarkdownPreview } from "./markdownPreview";
import { parseHeadings } from "../../utils/headings";
import { saveMarkdownFile } from "../../utils/fileSystem";
import { isolateBidiRuns, resolvePropertiesDirection } from "../../utils/bidi";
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

  const [markdown, setMarkdown] = useState("");
  const markdownRef = useRef(markdown);
  markdownRef.current = markdown;
  const [debouncedMarkdown, setDebouncedMarkdown] = useState(""); // Debounced for preview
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
  const previewTimerRef = useRef(null); // Timer for debounced preview updates
  const editorRef = useRef(null);
  const editorPaneRef = useRef(null); // Outer scroll container for the editor pane
  const previewPaneRef = useRef(null);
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
      const content = markdown.toLowerCase();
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
    [markdown]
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
    // Clear pending update when switching notes
    if (updateTimerRef.current) {
      clearTimeout(updateTimerRef.current);
      updateTimerRef.current = null;
    }
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    localEditPendingRef.current = false;
    localEditNoteIdRef.current = null;

    const currentNote = getCurrentNote();

    if (currentNote) {
      const content = currentNote.content || "";
      setMarkdown(content);
      setDebouncedMarkdown(content); // Initialize preview immediately on note switch
    } else {
      setMarkdown("");
      setDebouncedMarkdown("");
    }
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
      if (previewTimerRef.current) {
        clearTimeout(previewTimerRef.current);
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
    (noteId = currentNoteId, content = markdownRef.current) => {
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
    [currentNoteId, updateNote]
  );

  // The store writes notes on its own schedule and from places this component
  // cannot see (leaving the window, closing a tab, quitting). Any of those can
  // land between a keystroke and the debounce that pushes it into the store, so
  // the store is handed a way to drain that gap before it writes.
  useEffect(() => registerPendingEditFlusher(flushPendingNoteUpdate), [flushPendingNoteUpdate]);

  // Manual save function (reads markdownRef.current so Cmd+S listener doesn't thrash per keystroke)
  const handleSave = useCallback(async () => {
    if (htmlEditorRef.current && isHtmlCurrent) {
      await htmlEditorRef.current.save();
      return;
    }
    if (!currentNoteId || isSaving) return;

    const currentNote = getCurrentNote();
    const latestMarkdown = markdownRef.current;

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

  const handleMarkdownChange = (value) => {
    // Update local state immediately for instant typing
    setMarkdown(value);
    localEditPendingRef.current = true;
    localEditNoteIdRef.current = currentNoteId;
    // Note: dirty state is tracked in the store when updateNote is called

    // Debounce preview update to avoid expensive markdown parsing on every keystroke
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
    }
    previewTimerRef.current = setTimeout(() => {
      setDebouncedMarkdown(value);
    }, 150); // Update preview 150ms after typing stops

    // Debounce store update to avoid localStorage serialization on every keystroke
    if (currentNoteId) {
      const noteIdForUpdate = currentNoteId;
      if (updateTimerRef.current) {
        clearTimeout(updateTimerRef.current);
      }

      updateTimerRef.current = setTimeout(() => {
        updateNote(noteIdForUpdate, value);
        if (localEditNoteIdRef.current === noteIdForUpdate) {
          localEditPendingRef.current = false;
          localEditNoteIdRef.current = null;
        }
        updateTimerRef.current = null;
      }, 300); // Update store 300ms after typing stops
    }
  };

  const handlePropertiesApply = useCallback(
    async (nextMarkdown) => {
      if (!currentNoteId) return;

      setMarkdown(nextMarkdown);
      setDebouncedMarkdown(nextMarkdown);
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
    [currentNoteId, updateNote, getCurrentNote, saveCurrentNoteToDisk, addNotification]
  );

  const insertMarkdown = (before, after = "", placeholder = "") => {
    if (!editorRef.current) return;

    const view = editorRef.current.getView();
    if (!view) return;

    const { from, to } = view.state.selection.main;
    const selectedText = view.state.sliceDoc(from, to);
    const replacement = before + (selectedText || placeholder) + after;

    // Calculate new cursor position
    const newCursorPos = from + before.length + (selectedText || placeholder).length;

    view.dispatch({
      changes: { from, to, insert: replacement },
      selection: { anchor: newCursorPos },
      scrollIntoView: true,
    });

    view.focus();
  };

  // Effective text direction: per-note frontmatter (`dir: rtl` / `rtl: true`) overrides global setting.
  const effectiveTextDirection = useMemo(() => {
    const props = getNoteProperties(debouncedMarkdown);
    return resolvePropertiesDirection(props) || globalTextDirection || "auto";
  }, [debouncedMarkdown, globalTextDirection]);

  // Memoize preview HTML - only recalculate when debouncedMarkdown changes
  const previewHtml = useMemo(() => {
    if (viewMode !== "read") return { __html: "" };
    try {
      // Use debouncedMarkdown to avoid expensive parsing on every keystroke
      const safeMarkdown = debouncedMarkdown || "";
      return {
        __html: renderMarkdownPreview(safeMarkdown, { textDirection: effectiveTextDirection }),
      };
    } catch (error) {
      console.error("Markdown rendering error:", error);
      return { __html: "<p>Error rendering markdown</p>" };
    }
    // `currentNoteFilePath` is a dependency because it decides what a relative
    // image path resolves to, even when the markdown itself is unchanged.
  }, [viewMode, debouncedMarkdown, currentNoteFilePath, rootFolderPath, effectiveTextDirection]);

  // Cached headings for Read-mode scroll sync (avoids re-parsing the whole doc on every scroll frame).
  const cachedHeadings = useMemo(() => parseHeadings(debouncedMarkdown), [debouncedMarkdown]);
  const cachedHeadingsRef = useRef(cachedHeadings);
  cachedHeadingsRef.current = cachedHeadings;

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

  // Isolate mixed-direction runs in the rendered preview (scoped to previewPaneRef).
  useEffect(() => {
    if (viewMode !== "read") return;
    const container = previewPaneRef.current?.querySelector(".markdown-preview");
    if (!container) return;
    isolateBidiRuns(container);
  }, [previewHtml, viewMode]);

  // Handle interactive checkboxes in preview - use debouncedMarkdown & proper listener cleanup
  useEffect(() => {
    if (viewMode !== "read") return undefined;

    const container = previewPaneRef.current?.querySelector(".markdown-preview");
    if (!container) return undefined;

    const checkboxes = container.querySelectorAll('input[type="checkbox"]:not(.md-task-custom)');
    const cleanups = [];

    const handleCheckboxChange = (index) => {
      const regex = /^(\s*)[-*+]\s+\[([ xX])\]/gm;
      let matchCount = 0;
      const newMarkdown = markdownRef.current.replace(regex, (fullMatch, _indent, currentState) => {
        if (matchCount === index) {
          matchCount++;
          const newState = currentState === " " ? "x" : " ";
          return fullMatch.replace(`[${currentState}]`, `[${newState}]`);
        }
        matchCount++;
        return fullMatch;
      });

      handleMarkdownChange(newMarkdown);
    };

    checkboxes.forEach((checkbox, index) => {
      checkbox.disabled = false;
      checkbox.style.cursor = "pointer";

      const listener = () => {
        handleCheckboxChange(index);
      };

      checkbox.addEventListener("change", listener);
      cleanups.push(() => checkbox.removeEventListener("change", listener));
    });

    return () => {
      cleanups.forEach((fn) => fn());
    };
  }, [debouncedMarkdown, viewMode]);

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
  }, [debouncedMarkdown, viewMode, addNotification]); // Use debouncedMarkdown instead of markdown

  // Render mermaid diagrams after preview HTML is in the DOM (scoped to previewPaneRef)
  useEffect(() => {
    if (viewMode !== "read") return;

    const container = previewPaneRef.current?.querySelector(".markdown-preview");
    if (!container) return;

    const mermaidElements = container.querySelectorAll(".mermaid");
    if (mermaidElements.length === 0) return;

    getMermaid()
      .then((mermaid) => {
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
        mermaid.run({ nodes: mermaidElements }).catch((err) => {
          console.error("Mermaid rendering failed:", err);
        });
      })
      .catch((err) => {
        console.error("Failed to load mermaid:", err);
      });
  }, [debouncedMarkdown, viewMode]);

  const scrollToSubpath = useCallback((subpath) => {
    if (!subpath) return;
    const isBlock = subpath.startsWith("^");
    const targetId = isBlock ? `block-${subpath.slice(1)}` : slugify(subpath);

    // Try Read preview DOM first
    const previewContainer = previewPaneRef.current?.querySelector(".markdown-preview");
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

  const handlePreviewClick = useCallback(
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;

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
          const previewContainer = target.closest(".markdown-preview");
          const targetElement = previewContainer?.querySelector(`#${CSS.escape(targetId)}`);
          if (targetElement) {
            targetElement.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }
        return;
      }

      const anchor = target.closest("a[data-wikilink-target]");
      if (!anchor) return;

      event.preventDefault();
      event.stopPropagation();

      const linkTarget = anchor.getAttribute("data-wikilink-target");
      navigateWikiLink(linkTarget);
    },
    [navigateWikiLink]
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
        const lines = markdownRef.current.split("\n");
        let position = 0;
        for (let i = 0; i < header.line - 1 && i < lines.length; i++) {
          position += lines[i].length + 1; // +1 for newline
        }
        editorRef.current.scrollToPosition(position);
      }

      // Also scroll preview to the heading anchor if visible
      if (viewMode === "read") {
        const previewContainer = previewPaneRef.current?.querySelector(".markdown-preview");
        if (previewContainer && header.id) {
          const targetElement = previewContainer.querySelector(`#${CSS.escape(header.id)}`);
          if (targetElement) {
            targetElement.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }
      }
    },
    [viewMode]
  );

  // Keep the outline rail in sync with what's at the top of the viewport.
  // Source/Live ask CodeMirror which document position sits at the pane's top
  // edge; Read walks the rendered headings and picks the last one above it.
  useEffect(() => {
    const pane = viewMode === "read" ? previewPaneRef.current : editorPaneRef.current;
    if (!pane) return undefined;

    let frame = null;

    const measure = () => {
      frame = null;
      const rect = pane.getBoundingClientRect();
      const probeY = rect.top + 6;

      if (viewMode === "read") {
        const nodes = pane.querySelectorAll("h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]");
        let line = 1;
        let index = 0;
        for (const node of nodes) {
          index += 1;
          if (node.getBoundingClientRect().top <= probeY + 4) line = index;
          else break;
        }
        // Use memoized headings instead of re-parsing the whole document on every scroll frame.
        setOutlineLine(cachedHeadingsRef.current[line - 1]?.line ?? 1);
        return;
      }

      const view = editorRef.current?.getView?.();
      if (!view) return;
      const pos = view.posAtCoords({ x: rect.left + 12, y: probeY }, false);
      if (pos == null) return;
      setOutlineLine(view.state.doc.lineAt(pos).number);
    };

    const onScroll = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(measure);
    };

    measure();
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      pane.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [viewMode, focusMode]);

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
    if (nextContent !== markdown) {
      setMarkdown(nextContent);
      setDebouncedMarkdown(nextContent);
    }
  }, [currentNoteId, currentNote?.content, hasUnsavedChanges, markdown]);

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
      <div className="flex-1 min-h-0 overflow-hidden relative editor-container">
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
                  value={markdown}
                  onChange={handleMarkdownChange}
                  onVimModeChange={handleVimModeChange}
                  onSelectionChange={setSelection}
                  onNavigateWikiLink={navigateWikiLink}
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
                  <div
                    className="markdown-preview"
                    dir={effectiveTextDirection}
                    dangerouslySetInnerHTML={previewHtml}
                  />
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
              setMarkdown(content);
              setDebouncedMarkdown(content);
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
