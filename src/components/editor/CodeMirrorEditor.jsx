import { useEffect, useRef, useState, useImperativeHandle, forwardRef } from "react";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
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

const CodeMirrorEditor = forwardRef(
  (
    {
      value,
      onChange,
      onVimModeChange,
      onSelectionChange,
      onNavigateWikiLink = null,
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
    const lastDocStringRef = useRef(value);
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

    // Update aria-label in-place without recreating EditorView on note switch.
    useEffect(() => {
      if (viewRef.current) {
        viewRef.current.contentDOM.setAttribute("aria-label", ariaLabel);
      }
    }, [ariaLabel]);

    // Initialize CodeMirror
    useEffect(() => {
      if (!editorRef.current) return;

      if (cachedVimSetup) {
        cachedVimSetup.setVimVisualLineMotion(enableVimMode && vimVisualLineMotion);
      }

      const extensions = createExtensions({
        readOnly,
        placeholderText: placeholder,
        onUpdate: (newValue) => {
          lastDocStringRef.current = newValue;
          if (!suppressOnChangeRef.current && updateListenerRef.current) {
            updateListenerRef.current(newValue);
          }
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
        language,
        lineSeparator,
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

      const initialDoc = lastDocStringRef.current ?? value ?? "";
      const state = EditorState.create({
        doc: initialDoc,
        extensions: autoHeight
          ? extensions.concat(selectionExt, autoHeightTheme)
          : extensions.concat(selectionExt),
      });

      const view = new EditorView({
        state,
        parent: editorRef.current,
      });

      view.contentDOM.setAttribute("aria-label", ariaLabel);
      view.contentDOM.setAttribute("aria-multiline", "true");
      view.contentDOM.setAttribute("role", "textbox");
      view.contentDOM.setAttribute("aria-readonly", readOnly ? "true" : "false");

      viewRef.current = view;

      // Initial mode sync after Vim extension initializes
      scheduleVimModeStatusSync();

      return () => {
        if (vimStatusSyncFrameRef.current !== null) {
          cancelAnimationFrame(vimStatusSyncFrameRef.current);
          vimStatusSyncFrameRef.current = null;
        }
        if (vimStatusTimerRef.current !== null) {
          clearTimeout(vimStatusTimerRef.current);
          vimStatusTimerRef.current = null;
        }
        view.destroy();
        viewRef.current = null;
      };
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
      lineSeparator,
      textDirection,
    ]);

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

    // Update document when value changes externally (e.g., switching notes)
    useEffect(() => {
      if (!viewRef.current) return;
      if (value === lastDocStringRef.current) return;

      const currentValue = viewRef.current.state.doc.toString();
      if (value !== currentValue) {
        // Suppress onChange to avoid marking note dirty when loading content
        suppressOnChangeRef.current = true;
        lastDocStringRef.current = value || "";
        viewRef.current.dispatch({
          changes: {
            from: 0,
            to: currentValue.length,
            insert: value || "",
          },
        });
        suppressOnChangeRef.current = false;
        scheduleVimModeStatusSync();
      }
    }, [value]);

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
