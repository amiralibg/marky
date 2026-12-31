import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useImperativeHandle,
  forwardRef,
} from "react";
import { EditorView } from "@codemirror/view";
import { EditorState, StateEffect } from "@codemirror/state";
import { createExtensions } from "./extensions";

// Cached lazy modules so Vim (~140KB) and HTML grammar are never parsed unless used.
let cachedVimModule = null;
let cachedVimSetup = null;
let cachedHtmlModule = null;

// When the editor should grow to fit its content and let an outer container
// handle scrolling (so a page header can scroll away with the text), override
// the base theme's fixed height and internal scroller.
const autoHeightTheme = EditorView.theme({
  "&": { height: "auto !important" },
  ".cm-scroller": { overflow: "visible !important" },
});

/**
 * Editor states of notes that are not on screen, by `docKey`.
 *
 * Opening another note used to replace the text inside one shared state, undo
 * history included. ⌘Z in the note you had just opened then brought back the
 * *previous* note's text, and auto-save wrote it over this note's file. Each
 * note now keeps a state of its own: its history, its cursor, its folds. It
 * outlives the component too, so a trip through Read mode loses nothing.
 */
const editorStates = new Map();
const EDITOR_STATE_LIMIT = 40;

const storeEditorState = (key, state) => {
  if (!key) return;
  editorStates.delete(key);
  editorStates.set(key, state);
  if (editorStates.size > EDITOR_STATE_LIMIT) {
    editorStates.delete(editorStates.keys().next().value);
  }
};

// The one change that turns `before` into `after`, leaving the rest alone.
const minimalChange = (before, after) => {
  const limit = Math.min(before.length, after.length);
  let from = 0;
  while (from < limit && before.charCodeAt(from) === after.charCodeAt(from)) from += 1;
  let tail = 0;
  while (
    tail < limit - from &&
    before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)
  ) {
    tail += 1;
  }
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail) };
};

const CodeMirrorEditor = forwardRef(
  (
    {
      value,
      // The same as `value` for a parent that does not want a string per
      // keystroke: `getValue` reads the text when it is needed, `valueVersion`
      // changes when it was changed from outside, and `onDocChange` is handed
      // a function that reads the new text instead of the text.
      getValue = null,
      valueVersion = null,
      onDocChange = null,
      // Which document this is. A new key brings its own editor state.
      docKey = null,
      // The key this same document had a moment ago, when it was just renamed.
      docKeyWas = null,
      onChange,
      onVimModeChange,
      onSelectionChange,
      onNavigateWikiLink = null,
      onOpenExternal = null,
      placeholder = "",
      readOnly = false,
      className = "",
      enableLineNumbers = true,
      enableVimMode = false,
      vimVisualLineMotion = true,
      enableTypewriterMode = false,
      enableLivePreview = false,
      editorSearchKeymap = null,
      formattingKeymaps = {},
      getNotes = () => [],
      getTags = () => [],
      saveImage = null,
      onImageError = null,
      ariaLabel = "Markdown editor",
      autoHeight = false,
      language = "markdown",
      lineSeparator = null,
      textDirection = "auto",
    },
    ref
  ) => {
    const editorRef = useRef(null);
    const viewRef = useRef(null);
    const updateListenerRef = useRef(null);
    const vimModeChangeListenerRef = useRef(null);
    const navigateWikiLinkRef = useRef(onNavigateWikiLink);
    const getNotesRef = useRef(null);
    const getTagsRef = useRef(null);
    const saveImageRef = useRef(null);
    const onImageErrorRef = useRef(null);
    const suppressOnChangeRef = useRef(false);
    // The document as last given to or taken from the parent, and its text once
    // someone has asked for it.
    const readValue = () => {
      const text = (getValue ? getValue() : value) || "";
      return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
    };
    // Inside the editor a line always ends in "\n", whatever the file uses: every
    // edit made in code is written that way. The file's own line break goes back
    // in where the text leaves.
    const lineSeparatorRef = useRef(lineSeparator);
    lineSeparatorRef.current = lineSeparator;
    const readValueRef = useRef(readValue);
    readValueRef.current = readValue;
    const docKeyRef = useRef(null);
    const extensionsRef = useRef([]);
    const docChangeListenerRef = useRef(onDocChange);
    docChangeListenerRef.current = onDocChange;
    const openExternalRef = useRef(onOpenExternal);
    openExternalRef.current = onOpenExternal;
    const vimStatusSyncFrameRef = useRef(null);
    const vimStatusTimerRef = useRef(null);
    const lastVimStatusRef = useRef({ mode: null, keyBuffer: null });
    const selectionListenerRef = useRef(null);
    const editorSearchKeymapRef = useRef(editorSearchKeymap);
    const formattingKeymapsRef = useRef(formattingKeymaps);
    editorSearchKeymapRef.current = editorSearchKeymap;
    formattingKeymapsRef.current = formattingKeymaps;
    const keymapSignature = JSON.stringify([editorSearchKeymap, formattingKeymaps]);

    const [vimReady, setVimReady] = useState(() => Boolean(cachedVimModule && cachedVimSetup));
    const [htmlReady, setHtmlReady] = useState(() => Boolean(cachedHtmlModule));

    useEffect(() => {
      if (!enableVimMode || (cachedVimModule && cachedVimSetup)) return;
      let cancelled = false;
      Promise.all([import("@replit/codemirror-vim"), import("./vimSetup")]).then(
        ([vimMod, setupMod]) => {
          cachedVimModule = vimMod;
          cachedVimSetup = setupMod;
          if (!cancelled) setVimReady(true);
        }
      );
      return () => {
        cancelled = true;
      };
    }, [enableVimMode]);

    useEffect(() => {
      if (language !== "html" || cachedHtmlModule) return;
      let cancelled = false;
      import("@codemirror/lang-html").then((mod) => {
        cachedHtmlModule = mod;
        if (!cancelled) setHtmlReady(true);
      });
      return () => {
        cancelled = true;
      };
    }, [language]);

    useEffect(() => {
      selectionListenerRef.current = onSelectionChange;
    }, [onSelectionChange]);

    useEffect(() => {
      navigateWikiLinkRef.current = onNavigateWikiLink;
    }, [onNavigateWikiLink]);

    // Store onChange, onVimModeChange, and getNotes in refs to avoid recreating extensions
    useEffect(() => {
      updateListenerRef.current = onChange;
    }, [onChange]);

    useEffect(() => {
      vimModeChangeListenerRef.current = onVimModeChange;
    }, [onVimModeChange]);

    useEffect(() => {
      getNotesRef.current = getNotes;
    }, [getNotes]);

    useEffect(() => {
      getTagsRef.current = getTags;
    }, [getTags]);

    // Held in refs for the same reason as getNotes/getTags: the callbacks are
    // rebuilt on every render of the parent, and reading them through a ref
    // keeps that from tearing down and rebuilding the whole editor.
    useEffect(() => {
      saveImageRef.current = saveImage;
    }, [saveImage]);

    useEffect(() => {
      onImageErrorRef.current = onImageError;
    }, [onImageError]);

    const emitVimModeStatus = () => {
      if (
        !enableVimMode ||
        !cachedVimModule ||
        !viewRef.current ||
        !vimModeChangeListenerRef.current
      )
        return;

      try {
        const cm = cachedVimModule.getCM(viewRef.current);
        if (!cm) return;
        const mode = cm.state.vim?.mode || "normal";
        const keyBuffer = cm.state.vim?.inputState?.keyBuffer || "";
        if (
          mode !== lastVimStatusRef.current.mode ||
          keyBuffer !== lastVimStatusRef.current.keyBuffer
        ) {
          lastVimStatusRef.current = { mode, keyBuffer };
          vimModeChangeListenerRef.current({ mode, keyBuffer });
        }
      } catch {
        // Vim not initialized yet
      }
    };

    const scheduleVimModeStatusSync = () => {
      if (!enableVimMode || !cachedVimModule) return;
      if (vimStatusSyncFrameRef.current !== null) {
        cancelAnimationFrame(vimStatusSyncFrameRef.current);
      }
      vimStatusSyncFrameRef.current = requestAnimationFrame(() => {
        vimStatusSyncFrameRef.current = null;
        emitVimModeStatus();
      });
    };

    const makeState = (text) =>
      EditorState.create({ doc: text, extensions: extensionsRef.current });

    // The state for `key`: the one it was left with if the text is still the
    // same, or a fresh one.
    const stateFor = (key, text) => {
      const saved = key ? editorStates.get(key) : null;
      if (!saved || saved.sliceDoc() !== text) {
        return makeState(text);
      }
      // Its extensions close over whichever editor it was last shown in.
      return saved.update({ effects: StateEffect.reconfigure.of(extensionsRef.current) }).state;
    };

    // Build the configuration, and the view the first time. A later change of
    // settings reconfigures the state in place, so switching between Source
    // and Live keeps the undo history and the cursor.
    useLayoutEffect(() => {
      if (!editorRef.current) return;

      if (cachedVimSetup) {
        cachedVimSetup.setVimVisualLineMotion(enableVimMode && vimVisualLineMotion);
      }

      const extensions = createExtensions({
        readOnly,
        placeholderText: placeholder,
        onUpdate: (state) => {
          if (suppressOnChangeRef.current) return;
          const read = () => {
            const text = state.doc.toString();
            const lineBreak = lineSeparatorRef.current;
            return lineBreak ? text.replace(/\n/g, lineBreak) : text;
          };
          if (docChangeListenerRef.current) docChangeListenerRef.current(read);
          else updateListenerRef.current?.(read());
        },
        onVimModeChange: (vimStatus) => {
          if (
            vimStatus.mode !== lastVimStatusRef.current.mode ||
            vimStatus.keyBuffer !== lastVimStatusRef.current.keyBuffer
          ) {
            lastVimStatusRef.current = vimStatus;
            if (vimModeChangeListenerRef.current) {
              vimModeChangeListenerRef.current(vimStatus);
            }
          }
        },
        enableLineNumbers,
        enableVimMode: enableVimMode && Boolean(cachedVimModule),
        vimVisualLineMotion,
        enableTypewriterMode,
        enableLivePreview,
        editorSearchKeymap: editorSearchKeymapRef.current,
        formattingKeymaps: formattingKeymapsRef.current,
        getNotes: () => (getNotesRef.current ? getNotesRef.current() : []),
        getTags: () => (getTagsRef.current ? getTagsRef.current() : []),
        // Always registered: an editor with nowhere to save an image should say
        // so, which is more use than a paste that silently does nothing.
        saveImage: (file) =>
          saveImageRef.current
            ? saveImageRef.current(file)
            : Promise.reject(new Error("Images can only be added to a saved note.")),
        onImageError: (error) => onImageErrorRef.current?.(error),
        onNavigateWikiLink: (target, event) => navigateWikiLinkRef.current?.(target, event),
        onOpenExternal: (href) => openExternalRef.current?.(href),
        language,
        textDirection,
        htmlLangExtension:
          language === "html" && cachedHtmlModule
            ? cachedHtmlModule.html({ autoCloseTags: true })
            : null,
        vimExtension: enableVimMode && cachedVimModule ? cachedVimModule.vim() : null,
        vimBlockStepSyncExtension:
          enableVimMode && cachedVimSetup ? cachedVimSetup.vimBlockStepSync : null,
        getVimCM: cachedVimModule?.getCM || null,
      });

      const EMPTY_SELECTION = Object.freeze({ empty: true });
      let lastSelectionWasEmpty = true;

      // Emit selection geometry so the parent can float a selection toolbar.
      const emitSelection = (view) => {
        const cb = selectionListenerRef.current;
        if (!cb) return;
        const sel = view.state.selection.main;
        if (sel.empty) {
          if (!lastSelectionWasEmpty) {
            lastSelectionWasEmpty = true;
            cb(EMPTY_SELECTION);
          }
          return;
        }
        const start = view.coordsAtPos(sel.from);
        const end = view.coordsAtPos(sel.to);
        if (!start || !end) {
          if (!lastSelectionWasEmpty) {
            lastSelectionWasEmpty = true;
            cb(EMPTY_SELECTION);
          }
          return;
        }
        lastSelectionWasEmpty = false;
        cb({
          empty: false,
          from: sel.from,
          to: sel.to,
          rect: {
            top: Math.min(start.top, end.top),
            bottom: Math.max(start.bottom, end.bottom),
            left: Math.min(start.left, end.left),
            right: Math.max(start.right, end.right),
          },
        });
      };

      const selectionExt = EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged || update.geometryChanged) {
          emitSelection(update.view);
        }
      });

      extensionsRef.current = autoHeight
        ? extensions.concat(selectionExt, autoHeightTheme)
        : extensions.concat(selectionExt);

      if (viewRef.current) {
        viewRef.current.dispatch({
          effects: StateEffect.reconfigure.of(extensionsRef.current),
        });
      } else {
        docKeyRef.current = docKey;
        viewRef.current = new EditorView({
          state: stateFor(docKey, readValueRef.current()),
          parent: editorRef.current,
        });
      }
      const dom = viewRef.current.contentDOM;
      dom.setAttribute("aria-label", ariaLabel);
      dom.setAttribute("aria-multiline", "true");
      dom.setAttribute("role", "textbox");
      dom.setAttribute("aria-readonly", readOnly ? "true" : "false");

      // Initial mode sync after Vim extension initializes
      scheduleVimModeStatusSync();
    }, [
      readOnly,
      placeholder,
      enableLineNumbers,
      enableVimMode,
      vimReady,
      vimVisualLineMotion,
      enableTypewriterMode,
      enableLivePreview,
      keymapSignature,
      autoHeight,
      language,
      htmlReady,
      textDirection,
    ]);

    useLayoutEffect(
      () => () => {
        if (vimStatusSyncFrameRef.current !== null) {
          cancelAnimationFrame(vimStatusSyncFrameRef.current);
          vimStatusSyncFrameRef.current = null;
        }
        if (vimStatusTimerRef.current !== null) {
          clearTimeout(vimStatusTimerRef.current);
          vimStatusTimerRef.current = null;
        }
        if (viewRef.current) {
          storeEditorState(docKeyRef.current, viewRef.current.state);
          viewRef.current.destroy();
          viewRef.current = null;
        }
      },
      []
    );

    useEffect(() => {
      viewRef.current?.contentDOM.setAttribute("aria-label", ariaLabel);
    }, [ariaLabel]);

    // Some Vim mode transitions (notably Insert -> Normal via Esc) may not dispatch
    // a document-changing transaction immediately, so sync status on editor key events too.
    useEffect(() => {
      if (!enableVimMode || !vimReady || !editorRef.current) return;

      const root = editorRef.current;
      const handleKeyEvent = () => {
        scheduleVimModeStatusSync();
        if (vimStatusTimerRef.current !== null) {
          clearTimeout(vimStatusTimerRef.current);
        }
        vimStatusTimerRef.current = setTimeout(() => {
          vimStatusTimerRef.current = null;
          emitVimModeStatus();
        }, 0);
      };

      root.addEventListener("keydown", handleKeyEvent, true);
      root.addEventListener("keyup", handleKeyEvent, true);
      root.addEventListener("mouseup", handleKeyEvent, true);
      root.addEventListener("focusin", handleKeyEvent, true);

      return () => {
        root.removeEventListener("keydown", handleKeyEvent, true);
        root.removeEventListener("keyup", handleKeyEvent, true);
        root.removeEventListener("mouseup", handleKeyEvent, true);
        root.removeEventListener("focusin", handleKeyEvent, true);
        if (vimStatusTimerRef.current !== null) {
          clearTimeout(vimStatusTimerRef.current);
          vimStatusTimerRef.current = null;
        }
      };
    }, [enableVimMode, vimReady]);

    // Another note, or new text for this one from outside the editor.
    useLayoutEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const text = readValueRef.current();

      if (docKeyWas && docKeyWas === docKeyRef.current) {
        editorStates.delete(docKeyWas);
        docKeyRef.current = docKey;
      }
      if (docKeyRef.current !== docKey) {
        storeEditorState(docKeyRef.current, view.state);
        docKeyRef.current = docKey;
        view.setState(stateFor(docKey, text));
        selectionListenerRef.current?.({ empty: true });
        scheduleVimModeStatusSync();
        return;
      }

      const current = view.state.sliceDoc();
      if (text === current) return;
      // Suppress onChange to avoid marking note dirty when loading content
      suppressOnChangeRef.current = true;
      try {
        // Only what differs, so the cursor and the scroll position hold when a
        // file is edited elsewhere while it is open here.
        view.dispatch({ changes: minimalChange(current, text) });
      } finally {
        suppressOnChangeRef.current = false;
      }
      scheduleVimModeStatusSync();
    }, [docKey, getValue ? valueVersion : value]);

    // Expose methods to parent
    useImperativeHandle(
      ref,
      () => ({
        getView: () => viewRef.current,

        focus: () => {
          if (viewRef.current) {
            viewRef.current.focus();
          }
        },

        getSelection: () => {
          if (!viewRef.current) return { from: 0, to: 0 };
          const { from, to } = viewRef.current.state.selection.main;
          return { from, to };
        },

        setSelection: (from, to) => {
          if (!viewRef.current) return;
          viewRef.current.dispatch({
            selection: { anchor: from, head: to },
            scrollIntoView: true,
          });
          viewRef.current.focus();
        },

        insertText: (text, from = null, to = null) => {
          if (!viewRef.current) return;

          const selection = viewRef.current.state.selection.main;
          const insertFrom = from !== null ? from : selection.from;
          const insertTo = to !== null ? to : selection.to;

          viewRef.current.dispatch({
            changes: { from: insertFrom, to: insertTo, insert: text },
            selection: { anchor: insertFrom + text.length },
            scrollIntoView: true,
          });
          viewRef.current.focus();
        },

        replaceSelection: (text) => {
          if (!viewRef.current) return;
          const { from, to } = viewRef.current.state.selection.main;
          viewRef.current.dispatch({
            changes: { from, to, insert: text },
            selection: { anchor: from + text.length },
            scrollIntoView: true,
          });
          viewRef.current.focus();
        },

        getSelectedText: () => {
          if (!viewRef.current) return "";
          const { from, to } = viewRef.current.state.selection.main;
          return viewRef.current.state.sliceDoc(from, to);
        },

        scrollToPosition: (pos) => {
          if (!viewRef.current) return;
          viewRef.current.dispatch({
            selection: { anchor: pos },
            scrollIntoView: true,
          });
          viewRef.current.focus();
        },
      }),
      []
    );

    return (
      <div
        ref={editorRef}
        className={`codemirror-wrapper editor-textarea ${className}`}
        style={
          autoHeight
            ? { height: "auto", overflow: "visible" }
            : { height: "100%", overflow: "auto" }
        }
      />
    );
  }
);

CodeMirrorEditor.displayName = "CodeMirrorEditor";

export default CodeMirrorEditor;
