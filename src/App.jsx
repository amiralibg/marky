import { useState, useEffect, useRef, useCallback, lazy, Suspense } from "react";
import Sidebar from "./components/sidebar";
const MarkdownEditor = lazy(() => import("./components/editor/MarkdownEditor"));
import OnboardingModal from "./components/modals/OnboardingModal";
import WorkspaceRequiredModal from "./components/modals/WorkspaceRequiredModal";
import NotificationToast from "./components/layout/NotificationToast";
import { LoadingState, SkeletonLines } from "./components/ui/Loading";
import TitleBar from "./components/layout/TitleBar";
import WindowResizeHandles from "./components/layout/WindowResizeHandles";
import ConfirmDialog from "./components/modals/ConfirmDialog";
import useNotesStore, { SETTINGS_TAB_ID } from "./store/notesStore";
import useSettingsStore, { matchesKeymap, normalizeSaveMode } from "./store/settingsStore";
import useUIStore from "./store/uiStore";
import { checkForAppUpdate } from "./utils/appUpdater";
import { windowVaultPath } from "./utils/windowVault";
import { listenForWindow } from "./utils/windowEvents";
import { startSettingsSync } from "./utils/settingsSync";
import { startAutoSync, stopAutoSync } from "./utils/autoSyncRunner";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { readMarkdownFile } from "./utils/fileSystem";
import {
  migrateLegacyStorage,
  ensureDraftsHydrated,
  setSideStoreErrorHandler,
} from "./utils/sideStore";
import { openNoteInNewWindow } from "./utils/noteWindows";
import { detectPlatform } from "./utils/platform";
import { isHtmlDocument } from "./utils/documentKind";
import { useFileWatcher } from "./hooks/useFileWatcher";
import { useSaveLifecycle } from "./hooks/useSaveLifecycle";

// The platform cannot change while the app runs, so this is read once.
const isLinux = detectPlatform() === "linux";

const getErrorMessage = (error) =>
  typeof error === "string" ? error : error?.message || "Please try again.";

const TemplateModal = lazy(() => import("./components/modals/TemplateModal"));
const ScheduleNoteModal = lazy(() => import("./components/modals/ScheduleNoteModal"));
const GraphModal = lazy(() => import("./components/modals/GraphModal"));
const SearchModal = lazy(() => import("./components/modals/SearchModal"));
const CommandPalette = lazy(() => import("./components/modals/CommandPalette"));
const KeymapsModal = lazy(() => import("./components/modals/KeymapsModal"));
const AttachmentManagerModal = lazy(() => import("./components/modals/AttachmentManagerModal"));
const ObsidianImportModal = lazy(() => import("./components/modals/ObsidianImportModal"));

const stripMarkdownExtension = (name = "") => name.replace(/\.(md|markdown|txt)$/i, "");

function App() {
  useFileWatcher();
  useSaveLifecycle();

  const hasItems = useNotesStore((state) => state.items.length > 0);
  const sidebarWidth = useNotesStore((state) => state.sidebarWidth);
  const setSidebarWidth = useNotesStore((state) => state.setSidebarWidth);
  const createNote = useNotesStore((state) => state.createNote);
  const createDailyNote = useNotesStore((state) => state.createDailyNote);
  const renameItem = useNotesStore((state) => state.renameItem);
  const selectNote = useNotesStore((state) => state.selectNote);
  const closeNote = useNotesStore((state) => state.closeNote);
  const currentNoteId = useNotesStore((state) => state.currentNoteId);
  const rootFolderPath = useNotesStore((state) => state.rootFolderPath);
  const scheduledNotesCount = useNotesStore((state) => state.scheduledNotes?.length || 0);
  const keymaps = useSettingsStore((state) => state.keymaps);
  const initializeSettings = useSettingsStore((state) => state.initializeSettings);
  const isRecordingKeymap = useSettingsStore((state) => state.isRecordingKeymap);
  const focusMode = useUIStore((state) => state.focusMode);
  const toggleFocusMode = useUIStore((state) => state.toggleFocusMode);
  const showWorkspaceModal = useUIStore((state) => state.showWorkspaceModal);
  const setShowWorkspaceModal = useUIStore((state) => state.setShowWorkspaceModal);
  const obsidianImportModal = useUIStore((state) => state.obsidianImportModal);
  const openObsidianImportModal = useUIStore((state) => state.openObsidianImportModal);
  const closeObsidianImportModal = useUIStore((state) => state.closeObsidianImportModal);
  const addNotification = useUIStore((state) => state.addNotification);
  const templateRequest = useUIStore((state) => state.templateRequest);
  const scheduleRequest = useUIStore((state) => state.scheduleRequest);
  const clearTemplateRequest = useUIStore((state) => state.clearTemplateRequest);
  const clearScheduleRequest = useUIStore((state) => state.clearScheduleRequest);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);

  // Initialize settings (apply accent color) on mount
  useEffect(() => {
    initializeSettings();
  }, [initializeSettings]);

  // Note history and unsaved drafts live on disk now. Migrate anything left in
  // localStorage from an older build, then load the drafts into memory so the
  // vault loader can read them synchronously. Failures are surfaced rather than
  // swallowed — silently losing a draft is what the old storage did.
  useEffect(() => {
    let cancelled = false;

    setSideStoreErrorHandler((action, error) => {
      if (cancelled) return;
      addNotification(`Marky couldn’t ${action}. ${getErrorMessage(error)}`, "error");
    });

    (async () => {
      const moved = await migrateLegacyStorage();
      await ensureDraftsHydrated();
      if (cancelled) return;
      if (moved.drafts || moved.history) {
        addNotification(
          `Moved ${moved.drafts} draft${moved.drafts === 1 ? "" : "s"} and ${moved.history} history snapshot${moved.history === 1 ? "" : "s"} to disk storage`,
          "success"
        );
      }
    })();

    return () => {
      cancelled = true;
      setSideStoreErrorHandler(null);
    };
  }, [addNotification]);

  // Settings are shared by every window; this keeps the copies in step.
  useEffect(() => startSettingsSync(), []);

  // The scheduler decides for itself whether auto-sync is switched on, so it is
  // safe to start unconditionally — it costs one idle timer when it is off.
  useEffect(() => {
    startAutoSync();
    return stopAutoSync;
  }, []);

  useEffect(() => {
    if (!import.meta.env.PROD) return;
    // One check per app, not per window: the main window owns it.
    if (windowVaultPath) return undefined;

    const timeoutId = window.setTimeout(() => {
      checkForAppUpdate({ silent: true });
    }, 3000);

    // The launch check often lands before the network is up — on a laptop
    // opening Marky before Wi-Fi reconnects, it always does. Rather than
    // reporting that as a problem, wait for the connection and look again.
    const onOnline = () => checkForAppUpdate({ silent: true });
    window.addEventListener("online", onOnline);

    return () => {
      window.clearTimeout(timeoutId);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  useEffect(() => {
    const settingsState = useSettingsStore.getState();
    if (rootFolderPath) {
      settingsState.syncWorkspaceSettings(rootFolderPath);
    } else {
      settingsState.clearActiveWorkspaceSettings();
    }
    // Avoid double attachment scan on cold launch when `refreshRootFromDisk` is already running.
    if (!useNotesStore.getState().isLoading) {
      useNotesStore.getState().refreshAttachmentIndex();
    }
  }, [rootFolderPath]);

  // Non-destructively detect `.obsidian/` when opening a vault for the first time
  // and offer one-click import of attachment folder, daily notes, and bookmarks.
  useEffect(() => {
    if (!rootFolderPath) return;
    const normalizedPath = rootFolderPath.replace(/\\/g, "/");
    const dismissed = useSettingsStore.getState().dismissedObsidianVaults || {};
    if (dismissed[normalizedPath]) return;

    let cancelled = false;
    import("./utils/obsidianImport")
      .then(({ inspectObsidianVault }) => inspectObsidianVault(rootFolderPath))
      .then((res) => {
        if (cancelled || !res?.isObsidianVault) return;
        addNotification(
          "Obsidian vault detected — import attachment settings, daily notes & bookmarks?",
          "info",
          10000,
          {
            label: "Import settings",
            onClick: () => openObsidianImportModal(rootFolderPath),
          }
        );
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [rootFolderPath, addNotification, openObsidianImportModal]);

  // Open top-level modals in response to requests from nested views.
  useEffect(() => {
    if (!templateRequest) return;
    setTemplateParentId(templateRequest.parentId ?? null);
    setShowTemplateModal(true);
    clearTemplateRequest();
  }, [templateRequest, clearTemplateRequest]);

  useEffect(() => {
    if (!scheduleRequest) return;

    // A schedule is a template plus a rhythm, so with no template named — the
    // dashboard's "New schedule" — the template picker is the first step.
    // Sending it straight to the schedule modal opened nothing at all, since
    // that modal renders null without a template.
    if (scheduleRequest.template) {
      setScheduleTemplate(scheduleRequest.template);
      setShowScheduleModal(true);
    } else {
      setTemplateParentId(null);
      setTemplateScheduleMode(true);
      setShowTemplateModal(true);
    }

    clearScheduleRequest();
  }, [scheduleRequest, clearScheduleRequest]);

  const startResizingSidebar = useCallback((e) => {
    e.preventDefault();
    setIsResizingSidebar(true);
  }, []);

  const stopResizingSidebar = useCallback(() => {
    setIsResizingSidebar(false);
  }, []);

  const resizeSidebar = useCallback(
    (e) => {
      if (isResizingSidebar) {
        const newWidth = e.clientX;
        if (newWidth >= 160 && newWidth <= 600) {
          setSidebarWidth(newWidth);
        }
      }
    },
    [isResizingSidebar, setSidebarWidth]
  );

  useEffect(() => {
    if (isResizingSidebar) {
      window.addEventListener("mousemove", resizeSidebar);
      window.addEventListener("mouseup", stopResizingSidebar);
    } else {
      window.removeEventListener("mousemove", resizeSidebar);
      window.removeEventListener("mouseup", stopResizingSidebar);
    }
    return () => {
      window.removeEventListener("mousemove", resizeSidebar);
      window.removeEventListener("mouseup", stopResizingSidebar);
    };
  }, [isResizingSidebar, resizeSidebar, stopResizingSidebar]);

  const processDueSchedules = useNotesStore((state) => state.processDueSchedules);
  const [showKeymapsModal, setShowKeymapsModal] = useState(false);
  const [showSidebar, setShowSidebar] = useState(true);
  const [closeConfirmation, setCloseConfirmation] = useState(null); // { noteId, noteName }

  // Modal states
  const [showTemplateModal, setShowTemplateModal] = useState(false);
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [showGraphModal, setShowGraphModal] = useState(false);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showAttachmentsModal, setShowAttachmentsModal] = useState(false);
  const [scheduleTemplate, setScheduleTemplate] = useState(null);
  const [templateScheduleMode, setTemplateScheduleMode] = useState(false);
  const [templateParentId, setTemplateParentId] = useState(null);
  const [renamingItem, setRenamingItem] = useState(null);
  // Section the settings tab should open on — set when a shortcut elsewhere in
  // the UI (e.g. the sidebar's "Scheduled" row) deep-links into settings.
  const [settingsSection, setSettingsSection] = useState(null);

  const sidebarRef = useRef(null);
  const editorRef = useRef(null);

  const handleTemplateSelect = useCallback(
    async (template) => {
      try {
        await createNote(
          templateParentId,
          template.content,
          template.suggestedTitle || template.name
        );
      } catch (error) {
        if (error?.message && /exists/i.test(error.message)) {
          return;
        }
        console.error("Failed to create note:", error);
        if (/workspace/i.test(error.message)) {
          setShowWorkspaceModal(true);
        } else {
          addNotification("Failed to create note: " + error.message, "error");
        }
      }
    },
    [createNote, templateParentId, addNotification, setShowWorkspaceModal]
  );

  const handleScheduleTemplate = useCallback((template) => {
    setTemplateScheduleMode(false);
    setScheduleTemplate(template);
    setShowScheduleModal(true);
  }, []);

  const handleRenameSubmit = async (newName) => {
    const trimmed = newName.trim();
    if (renamingItem && trimmed) {
      try {
        await renameItem(renamingItem.id, trimmed);
      } catch (error) {
        console.error("Failed to rename item:", error);
        addNotification("Failed to rename: " + error.message, "error");
      }
    }
    setRenamingItem(null);
  };

  const handleCloseTab = useCallback(
    (noteId) => {
      // Settings tab can be closed directly without confirmation
      if (noteId === SETTINGS_TAB_ID) {
        closeNote(noteId);
        return;
      }

      // In auto mode `closeNote` writes the note on the way out, so there is
      // nothing to ask about. Manual mode still needs a decision from the user.
      const state = useNotesStore.getState();
      const isAutoSave = normalizeSaveMode(useSettingsStore.getState().saveMode) === "auto";
      if (!isAutoSave && state.isNoteDirty(noteId)) {
        const note = state.items.find((item) => item.id === noteId);
        setCloseConfirmation({ noteId, noteName: note?.name || "Untitled" });
        return;
      }

      closeNote(noteId);
    },
    [closeNote]
  );

  const handleSearchResultSelect = useCallback((query) => {
    // After a short delay, scroll to and highlight the text
    setTimeout(() => {
      if (editorRef.current?.scrollToAndHighlight) {
        editorRef.current.scrollToAndHighlight(query);
      }
    }, 100);
  }, []);

  // ⌘+ / ⌘- / ⌘0 and the palette's font commands all land here, so the
  // notification wording — and the "already at the limit" case — stays in one
  // place. The store clamps, so a step at either end returns the scale it was
  // already on.
  const stepFontScale = useCallback(
    (direction) => {
      const settings = useSettingsStore.getState();
      const before = settings.fontScale;
      const next =
        direction === 0 ? settings.resetFontScale() : settings.adjustFontScale(direction);

      if (next === before) {
        addNotification(
          direction > 0 ? "Already at the largest text size" : "Already at the smallest text size",
          "info"
        );
        return;
      }

      addNotification(`Text size ${next}%`, "success");
    },
    [addNotification]
  );

  const handleCommandExecute = useCallback(
    (command) => {
      const { action, payload } = command;

      switch (action) {
        case "selectNote":
          // Navigate to a note
          selectNote(payload);
          break;
        case "newNote":
          sidebarRef.current?.handleNewNote?.();
          break;
        case "newHtmlDocument":
          sidebarRef.current?.handleNewHtmlDocument?.(null);
          break;
        case "openDailyNote":
          createDailyNote()
            .then(() => addNotification("Daily note ready", "success", 1800))
            .catch((error) => {
              if (/workspace/i.test(error.message)) {
                setShowWorkspaceModal(true);
              } else {
                addNotification("Failed to create daily note: " + error.message, "error");
              }
            });
          break;
        case "newNoteInCurrentFolder": {
          const currentNote = useNotesStore.getState().getCurrentNote();
          setTemplateParentId(currentNote?.parentId || null);
          setShowTemplateModal(true);
          break;
        }
        case "openTemplatesForCurrentFolder": {
          const currentNote = useNotesStore.getState().getCurrentNote();
          setTemplateParentId(currentNote?.parentId || null);
          setShowTemplateModal(true);
          break;
        }
        case "newFolder":
          sidebarRef.current?.handleNewFolder?.();
          break;
        case "openFolder":
          sidebarRef.current?.handleOpenFolder?.();
          break;
        case "openFolderInNewWindow":
          sidebarRef.current?.handleOpenFolderInNewWindow?.();
          break;
        case "newWindow":
          sidebarRef.current?.handleNewWindow?.();
          break;
        case "save":
          // Trigger save in editor
          editorRef.current?.handleSave?.();
          break;
        case "search":
          setShowSearchModal(true);
          break;
        case "toggleSidebar":
          setShowSidebar((prev) => !prev);
          break;
        case "increaseFontSize":
          stepFontScale(1);
          break;
        case "decreaseFontSize":
          stepFontScale(-1);
          break;
        case "resetFontSize":
          stepFontScale(0);
          break;
        case "openGraph":
          setShowGraphModal(true);
          break;
        case "openAttachments":
          setShowAttachmentsModal(true);
          break;
        case "exportNote":
          editorRef.current?.handleExport?.();
          break;
        case "renameCurrentNote": {
          const currentNote = useNotesStore.getState().getCurrentNote();
          if (currentNote) {
            setRenamingItem(currentNote);
          } else {
            addNotification("No note is selected", "info");
          }
          break;
        }
        case "openCurrentNoteInNewWindow": {
          const currentNote = useNotesStore.getState().getCurrentNote();
          if (!currentNote?.filePath) {
            addNotification("Save this note to a file before opening it in a window", "warning");
            break;
          }
          openNoteInNewWindow(currentNote.filePath).catch((error) =>
            addNotification("Could not open a new window: " + error.message, "error")
          );
          break;
        }
        case "copyCurrentNotePath": {
          const currentNote = useNotesStore.getState().getCurrentNote();
          if (!currentNote?.filePath) {
            addNotification("Current note has no file path yet", "warning");
            break;
          }
          writeText(currentNote.filePath)
            .then(() => addNotification("Note path copied", "success", 1800))
            .catch((error) => addNotification("Failed to copy path: " + error.message, "error"));
          break;
        }
        case "copyCurrentNoteWikiLink": {
          const currentNote = useNotesStore.getState().getCurrentNote();
          if (!currentNote) {
            addNotification("No note is selected", "info");
            break;
          }
          // An HTML document's link names its kind, so a note given the same
          // name later cannot take the link over.
          const link = isHtmlDocument(currentNote)
            ? `[[${currentNote.name}.html]]`
            : `[[${stripMarkdownExtension(currentNote.name)}]]`;
          writeText(link)
            .then(() => addNotification("Wiki link copied", "success", 1800))
            .catch((error) =>
              addNotification("Failed to copy wiki link: " + error.message, "error")
            );
          break;
        }
        case "toggleCurrentNotePin": {
          const state = useNotesStore.getState();
          const currentNote = state.getCurrentNote();
          if (!currentNote) {
            addNotification("No note is selected", "info");
            break;
          }
          state.togglePinNote(currentNote.id);
          addNotification(
            state.isPinned(currentNote.id) ? "Note pinned" : "Note unpinned",
            "success",
            1800
          );
          break;
        }
        case "openSettings":
          selectNote(SETTINGS_TAB_ID);
          break;
        case "showShortcuts":
          setShowKeymapsModal(true);
          break;
        case "toggleFocusMode":
          toggleFocusMode();
          break;
        case "importObsidianVault":
          openObsidianImportModal(null);
          break;
        case "flipDirection":
        case "tidyPersian":
          editorRef.current?.runTextCommand?.(action);
          break;
        case "cycleTextDirection": {
          const settings = useSettingsStore.getState();
          const order = ["auto", "rtl", "ltr"];
          const current = settings.textDirection || "auto";
          const next = order[(order.indexOf(current) + 1) % order.length];
          settings.setTextDirection(next);
          const labels = { auto: "Auto (BiDi)", rtl: "RTL (Farsi)", ltr: "LTR" };
          addNotification(`Text direction: ${labels[next]}`, "info", 1800);
          break;
        }
        case "backupWorkspace": {
          const { rootFolderPath, items: storeItems } = useNotesStore.getState();
          const settings = useSettingsStore.getState();
          const { addNotification } = useUIStore.getState();
          if (!rootFolderPath) {
            addNotification("No workspace folder is open", "warning");
            break;
          }
          import("./utils/backup")
            .then(({ exportWorkspaceAsZip }) =>
              exportWorkspaceAsZip(rootFolderPath, storeItems, {
                themeId: settings.themeId,
                accentColorId: settings.accentColorId,
                vimMode: settings.vimMode,
              })
            )
            .then((path) => {
              if (path) addNotification("Workspace backup saved", "success");
            })
            .catch((err) => {
              console.error("Backup failed:", err);
              addNotification("Backup failed: " + err.message, "error");
            });
          break;
        }
        default:
          console.warn(`Unknown command action: ${action}`);
      }
    },
    [
      addNotification,
      createDailyNote,
      openObsidianImportModal,
      selectNote,
      setShowSidebar,
      setShowWorkspaceModal,
      stepFontScale,
      toggleFocusMode,
    ]
  );

  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const showOnboarding = !hasItems && !onboardingDismissed;

  // Global keyboard shortcut listener using configurable keymaps
  useEffect(() => {
    const handleKeyDown = (e) => {
      const key = e.key?.toLowerCase();
      const isNativeEditShortcut =
        (e.metaKey || e.ctrlKey) && ["c", "v", "x", "a", "z", "y"].includes(key);

      if (isNativeEditShortcut) {
        return;
      }

      // Don't handle shortcuts when recording a new keymap
      if (isRecordingKeymap) {
        return;
      }

      // Command palette - allow even when typing
      if (matchesKeymap(e, keymaps.commandPalette)) {
        e.preventDefault();
        setShowCommandPalette(true);
        return;
      }

      // Search modal - allow even when typing
      if (matchesKeymap(e, keymaps.search)) {
        e.preventDefault();
        setShowSearchModal(true);
        return;
      }

      // App text size. Allowed while typing: a zoom that stops working inside
      // the editor is a zoom that does not work. "+" and "_" are the shifted
      // faces of "=" and "-" and matchesKeymap compares shift exactly, so they
      // are accepted as aliases of whatever those actions are bound to.
      const isZoomChord = (e.metaKey || e.ctrlKey) && !e.altKey;
      if (matchesKeymap(e, keymaps.increaseFontSize) || (isZoomChord && e.key === "+")) {
        e.preventDefault();
        stepFontScale(1);
        return;
      }

      if (matchesKeymap(e, keymaps.decreaseFontSize) || (isZoomChord && e.key === "_")) {
        e.preventDefault();
        stepFontScale(-1);
        return;
      }

      if (matchesKeymap(e, keymaps.resetFontSize)) {
        e.preventDefault();
        stepFontScale(0);
        return;
      }

      // Close current tab (Cmd/Ctrl+W)
      // Allow this even when typing in the editor
      if (matchesKeymap(e, keymaps.closeTab)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (currentNoteId) {
          handleCloseTab(currentNoteId);
        }
        return;
      }

      // Focus mode toggle (Cmd/Ctrl+Shift+Enter) - allow even when typing
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.shiftKey) {
        e.preventDefault();
        toggleFocusMode();
        return;
      }

      // Escape exits focus mode
      if (e.key === "Escape" && focusMode) {
        e.preventDefault();
        toggleFocusMode();
        return;
      }

      // Don't handle other shortcuts when typing in inputs
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") {
        return;
      }

      // Show keymaps modal
      if (matchesKeymap(e, keymaps.showShortcuts)) {
        e.preventDefault();
        setShowKeymapsModal(true);
        return;
      }

      // Toggle sidebar
      if (matchesKeymap(e, keymaps.toggleSidebar)) {
        e.preventDefault();
        setShowSidebar((prev) => !prev);
        return;
      }

      // New note
      if (matchesKeymap(e, keymaps.newNote)) {
        e.preventDefault();
        sidebarRef.current?.handleNewNote?.();
        return;
      }

      // New folder
      if (matchesKeymap(e, keymaps.newFolder)) {
        e.preventDefault();
        sidebarRef.current?.handleNewFolder?.();
        return;
      }

      // Open folder
      if (matchesKeymap(e, keymaps.openFolder)) {
        e.preventDefault();
        sidebarRef.current?.handleOpenFolder?.();
        return;
      }

      // View modes
      // Toggle Focus Mode
      if (matchesKeymap(e, keymaps.toggleFocusMode)) {
        e.preventDefault();
        toggleFocusMode();
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    keymaps,
    isRecordingKeymap,
    currentNoteId,
    handleCloseTab,
    focusMode,
    stepFontScale,
    toggleFocusMode,
  ]);

  // Native macOS menu-bar event listeners
  useEffect(() => {
    let isMounted = true;
    const unlisteners = [];

    const attach = async (eventName, handler) => {
      try {
        // Menu actions are addressed to the focused window, so the listener has
        // to name this one — see `listenForWindow`.
        const unlisten = await listenForWindow(eventName, () => {
          if (isMounted) handler();
        });
        if (isMounted) {
          unlisteners.push(unlisten);
        } else {
          unlisten();
        }
      } catch (err) {
        console.error(`Failed to attach menu listener for ${eventName}:`, err);
      }
    };

    const register = async () => {
      await attach("menu://search", () => setShowSearchModal(true));
      await attach("menu://command-palette", () => setShowCommandPalette(true));
      await attach("menu://toggle-sidebar", () => setShowSidebar((prev) => !prev));
      // The old Editor/Split/Preview view commands are gone: the editor's real
      // modes (Source / Live / Read) live in its own segmented control now, and
      // these handlers dispatched mode ids that no longer exist.
      await attach("menu://focus-mode", () => toggleFocusMode());
      await attach("menu://font-larger", () => stepFontScale(1));
      await attach("menu://font-smaller", () => stepFontScale(-1));
      await attach("menu://font-reset", () => stepFontScale(0));
      await attach("menu://open-graph", () => setShowGraphModal(true));
      await attach("menu://open-settings", () => selectNote(SETTINGS_TAB_ID));
      await attach("menu://show-shortcuts", () => setShowKeymapsModal(true));
      await attach("menu://export-note", () => editorRef.current?.handleExport?.());
      await attach("menu://backup-workspace", () => {
        const { rootFolderPath, items: storeItems } = useNotesStore.getState();
        const settings = useSettingsStore.getState();
        if (!rootFolderPath) {
          addNotification("No workspace folder is open", "warning");
          return;
        }
        import("./utils/backup")
          .then(({ exportWorkspaceAsZip }) =>
            exportWorkspaceAsZip(rootFolderPath, storeItems, {
              themeId: settings.themeId,
              accentColorId: settings.accentColorId,
              vimMode: settings.vimMode,
            })
          )
          .then((path) => {
            if (path) addNotification("Workspace backup saved", "success");
          })
          .catch((err) => {
            addNotification("Backup failed: " + err.message, "error");
          });
      });
    };

    register();

    return () => {
      isMounted = false;
      unlisteners.forEach((fn) => {
        try {
          fn();
        } catch (_error) {
          // Ignore listener cleanup failures during teardown.
        }
      });
    };
  }, [
    toggleFocusMode,
    selectNote,
    addNotification,
    setShowSidebar,
    setShowSearchModal,
    setShowCommandPalette,
    setShowGraphModal,
    setShowKeymapsModal,
    stepFontScale,
  ]);

  // Open a file the OS handed us ("Open with Marky" / double-click / drag onto icon).
  const openExternalPath = useCallback(
    async (path) => {
      if (!path || typeof path !== "string") return;
      try {
        const content = await readMarkdownFile(path);
        const name = path.split(/[/\\]/).pop();
        const { loadNoteFromFile, selectNote: select } = useNotesStore.getState();
        const id = loadNoteFromFile({ content, path, name }, null);
        if (id) select(id);
      } catch (error) {
        console.error("Failed to open external file:", path, error);
        addNotification("Couldn't open file: " + error.message, "error");
      }
    },
    [addNotification]
  );

  useEffect(() => {
    // "Open with Marky" is an application-level event, so it goes to one
    // window: the main one. Without this guard every open vault window would
    // drain the queue and open the same file as a loose tab of its own.
    if (windowVaultPath) return undefined;

    let isMounted = true;
    const unlisteners = [];

    const setup = async () => {
      // Drain files queued by the OS before the UI was ready (launch / Open with).
      try {
        const pending = await invoke("take_pending_open_paths");
        if (isMounted && Array.isArray(pending)) {
          for (const path of pending) {
            await openExternalPath(path);
          }
        }
      } catch (_error) {
        // Not running under Tauri, or nothing queued — safe to ignore.
      }

      // Files opened while the app is already running.
      try {
        const unlisten = await listen("open-path", (event) => {
          if (isMounted) openExternalPath(event.payload);
        });
        if (isMounted) unlisteners.push(unlisten);
        else unlisten();
      } catch (error) {
        console.error("Failed to attach open-path listener:", error);
      }
    };

    setup();

    return () => {
      isMounted = false;
      unlisteners.forEach((fn) => {
        try {
          fn();
        } catch (_error) {
          // Ignore listener cleanup failures during teardown.
        }
      });
    };
  }, [openExternalPath]);

  useEffect(() => {
    if (typeof processDueSchedules !== "function" || scheduledNotesCount === 0) {
      return undefined;
    }

    let isMounted = true;

    const run = async () => {
      try {
        await processDueSchedules();
      } catch (error) {
        console.error("Scheduled note processing failed:", error);
      }
    };

    run();

    const interval = setInterval(() => {
      processDueSchedules().catch((error) => {
        if (!isMounted) return;
        console.error("Scheduled note processing failed:", error);
      });
    }, 60 * 1000);

    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, [processDueSchedules, scheduledNotesCount]);

  return (
    <div
      className={`app-shell h-screen flex flex-col text-text-primary overflow-hidden ${isResizingSidebar ? "select-none cursor-col-resize" : ""}`}
    >
      {/* Linux draws no frame of its own around an undecorated window. */}
      {isLinux && <WindowResizeHandles />}

      {/* Custom Title Bar */}
      {!focusMode && (
        <TitleBar
          /* Exactly the sidebar's width, so the title bar's leading actions sit
             over the sidebar column and the tabs start where the sheet does. */
          sidebarWidth={sidebarWidth}
          showSidebar={showSidebar}
          onNewNote={() => sidebarRef.current?.handleNewNote?.()}
          onNewFolder={() => sidebarRef.current?.handleNewFolder?.()}
          onToggleSidebar={() => setShowSidebar((prev) => !prev)}
          onCloseTab={handleCloseTab}
        />
      )}

      <div className="flex-1 flex relative overflow-hidden">
        {/* Sidebar. No border of its own: it and the title bar are the desk,
            one flat surface, and the sheet floating beside it carries the only
            edge. */}
        {!focusMode && (
          <div className="relative flex">
            <div
              className={`
              relative shrink-0
              ${!showSidebar ? "hidden" : ""}
              ${isResizingSidebar ? "transition-none" : "transition-transform duration-300 ease-in-out"}
              flex flex-col overflow-hidden
            `}
              style={{ width: `${sidebarWidth}px` }}
            >
              {showSidebar && (
                <Sidebar
                  ref={sidebarRef}
                  onSettingsClick={() => selectNote(SETTINGS_TAB_ID)}
                  onOpenGraph={() => setShowGraphModal(true)}
                  onOpenTemplate={(parentId) => {
                    setTemplateParentId(parentId);
                    setShowTemplateModal(true);
                  }}
                  onOpenScheduled={() => {
                    setSettingsSection("scheduling");
                    selectNote(SETTINGS_TAB_ID);
                  }}
                  onRenameItem={(item) => setRenamingItem(item)}
                  onOpenCommandPalette={() => setShowCommandPalette(true)}
                />
              )}
            </div>
            {/* Resize handle. Absolute and centred on the border rather than a
                column of its own: a column would push the editor 4px clear of
                the sidebar and leave a strip of bare background between them.
                Nothing to see at rest — the sheet's hairline is the only mark there —
                and the grab strip takes the accent under the pointer. */}
            {showSidebar && !focusMode && (
              <div
                onMouseDown={startResizingSidebar}
                style={{ left: `${sidebarWidth}px` }}
                className={`
              absolute inset-y-0 w-1 -translate-x-1/2 cursor-col-resize transition-colors z-20
              ${isResizingSidebar ? "bg-accent" : "bg-transparent hover:bg-accent/50"}
            `}
              />
            )}
          </div>
        )}

        {/* Main content — the sheet, floating on the desk: rounded on all
            four corners, held by a hairline ring (no shadow), with an 8px gap
            to the window's trailing and bottom edges — and to the leading edge
            too when the sidebar is hidden, so it never touches the frame.
            Focus mode is the one exception: there the sheet is the whole
            window. */}
        <div
          className={`flex-1 flex flex-col min-w-0 overflow-hidden ${
            focusMode ? "bg-bg-editor" : `sheet mb-2 me-2 ${showSidebar ? "" : "ms-2"}`
          } ${isResizingSidebar ? "pointer-events-none" : ""}`}
        >
          {/* Opening the editor's bundle (a large note's first open, a cold
              start): blank for a moment, then the shape of a note. */}
          <Suspense
            fallback={
              <LoadingState label="Opening the editor" className="flex-1 bg-bg-editor px-12 py-14">
                <div className="mx-auto max-w-[41rem]">
                  <SkeletonLines count={7} />
                </div>
              </LoadingState>
            }
          >
            <MarkdownEditor
              ref={editorRef}
              onOpenKeymapsModal={() => setShowKeymapsModal(true)}
              initialSettingsSection={settingsSection}
              focusMode={focusMode}
            />
          </Suspense>
        </div>
      </div>
      {showOnboarding && <OnboardingModal onSkip={() => setOnboardingDismissed(true)} />}
      {showWorkspaceModal && <WorkspaceRequiredModal />}
      <Suspense fallback={null}>
        {showKeymapsModal && (
          <KeymapsModal isOpen={showKeymapsModal} onClose={() => setShowKeymapsModal(false)} />
        )}
        {showTemplateModal && (
          <TemplateModal
            isOpen={showTemplateModal}
            scheduleByDefault={templateScheduleMode}
            onClose={() => {
              setShowTemplateModal(false);
              setTemplateScheduleMode(false);
            }}
            onSelectTemplate={handleTemplateSelect}
            onScheduleTemplate={handleScheduleTemplate}
          />
        )}
        {showScheduleModal && (
          <ScheduleNoteModal
            isOpen={showScheduleModal}
            template={scheduleTemplate}
            defaultFolderId={templateParentId}
            onClose={() => {
              setShowScheduleModal(false);
              setScheduleTemplate(null);
            }}
          />
        )}
        {showGraphModal && (
          <GraphModal isOpen={showGraphModal} onClose={() => setShowGraphModal(false)} />
        )}
        {showAttachmentsModal && (
          <AttachmentManagerModal
            isOpen={showAttachmentsModal}
            onClose={() => setShowAttachmentsModal(false)}
          />
        )}
        {showSearchModal && (
          <SearchModal
            isOpen={showSearchModal}
            onClose={() => setShowSearchModal(false)}
            onSelectResult={handleSearchResultSelect}
          />
        )}
        {showCommandPalette && (
          <CommandPalette
            isOpen={showCommandPalette}
            onClose={() => setShowCommandPalette(false)}
            onExecuteCommand={handleCommandExecute}
          />
        )}
        {obsidianImportModal.isOpen && (
          <ObsidianImportModal
            isOpen={obsidianImportModal.isOpen}
            detectedVaultPath={obsidianImportModal.detectedVaultPath}
            onClose={closeObsidianImportModal}
          />
        )}
      </Suspense>
      <NotificationToast />
      {renamingItem && (
        <RenameDialog
          item={renamingItem}
          onSubmit={handleRenameSubmit}
          onCancel={() => setRenamingItem(null)}
        />
      )}
      {closeConfirmation && (
        <ConfirmDialog
          isOpen={true}
          title="Unsaved changes"
          message={`Do you want to save changes to "${closeConfirmation.noteName}" before closing?`}
          confirmLabel="Save and close"
          cancelLabel="Discard"
          variant="warning"
          onConfirm={async () => {
            try {
              // Save the note before closing
              const prevNoteId = currentNoteId;
              selectNote(closeConfirmation.noteId);
              await useNotesStore.getState().saveCurrentNoteToDisk();
              closeNote(closeConfirmation.noteId);
              // Restore previous selection if it wasn't the one we closed
              if (prevNoteId !== closeConfirmation.noteId) {
                selectNote(prevNoteId);
              }
              setCloseConfirmation(null);
            } catch (error) {
              console.error("Failed to save note:", error);
              addNotification("Failed to save: " + error.message, "error");
            }
          }}
          onCancel={() => {
            closeNote(closeConfirmation.noteId);
            setCloseConfirmation(null);
          }}
        />
      )}
    </div>
  );
}

const RenameDialog = ({ item, onSubmit, onCancel }) => {
  const [newName, setNewName] = useState(item.name);

  const handleSubmit = async (e) => {
    e.preventDefault();
    await onSubmit(newName);
  };

  const handleKeyDown = (e) => {
    if (e.key === "Escape") {
      onCancel();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="modal-scrim animate-fade-in" aria-hidden="true" />
      <div
        className="glass-panel modal-panel relative w-full max-w-[400px] animate-fade-in"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-dialog-title"
      >
        <form onSubmit={handleSubmit}>
          <div className="px-6 pt-6">
            <h2 id="rename-dialog-title" className="modal-title mb-4">
              Rename {item.type === "folder" ? "folder" : "note"}
            </h2>
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={handleKeyDown}
              className="field"
              placeholder="New name"
              aria-label="New name"
              dir="auto"
              autoFocus
            />
          </div>
          <div className="modal-footer pt-5">
            <button type="button" onClick={onCancel} className="btn">
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={!newName.trim()}>
              Rename
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default App;
