import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import useNotesStore from "../../store/notesStore";
import useSettingsStore from "../../store/settingsStore";
import useUIStore from "../../store/uiStore";
import useModalAccessibility from "../../hooks/useModalAccessibility";
import {
  analyzeObsidianNotes,
  copyObsidianVaultToFolder,
  inspectObsidianVault,
  resolveBookmarkNoteIds,
} from "../../utils/obsidianImport";
import { BusyButton } from "../ui/Loading";

const folderNameOf = (path = "") =>
  path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "Vault";

/**
 * Obsidian Vault Migration & Compatibility Modal.
 *
 * Works in two entry paths:
 * 1. Standalone "Import from Obsidian" wizard (user picks an Obsidian vault folder,
 *    chooses In-Place non-destructive open OR Copy to a new folder).
 * 2. Auto-detected vault banner/dialog when opening a folder that already contains `.obsidian/`.
 */
function ObsidianImportModal({ isOpen, onClose, detectedVaultPath = null }) {
  const dialogRef = useRef(null);
  useModalAccessibility(isOpen, dialogRef);

  const loadFolderFromSystem = useNotesStore((s) => s.loadFolderFromSystem);
  const togglePinNote = useNotesStore((s) => s.togglePinNote);
  const addNotification = useUIStore((s) => s.addNotification);

  const [vaultPath, setVaultPath] = useState(detectedVaultPath || "");
  const [inspecting, setInspecting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [inspection, setInspection] = useState(null);
  const [mode, setMode] = useState("in-place"); // "in-place" | "copy"
  const [copyDestination, setCopyDestination] = useState("");

  // Import option toggles
  const [importAttachmentSettings, setImportAttachmentSettings] = useState(true);
  const [importDailyNotes, setImportDailyNotes] = useState(true);
  const [importBookmarks, setImportBookmarks] = useState(true);
  const [ignoreExcalidraw, setIgnoreExcalidraw] = useState(true);
  const [importTheme, setImportTheme] = useState(false);

  const isAlreadyOpen = Boolean(
    detectedVaultPath &&
    useNotesStore.getState().rootFolderPath &&
    useNotesStore.getState().rootFolderPath.replace(/\\/g, "/").toLowerCase() ===
      detectedVaultPath.replace(/\\/g, "/").toLowerCase()
  );

  const inspectPath = async (path) => {
    if (!path) return;
    setInspecting(true);
    try {
      const result = await inspectObsidianVault(path);
      setInspection(result);
    } catch (error) {
      console.error("Failed to inspect Obsidian vault:", error);
      setInspection({ isObsidianVault: false, config: null });
    } finally {
      setInspecting(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    if (detectedVaultPath) {
      setVaultPath(detectedVaultPath);
      setMode("in-place");
      inspectPath(detectedVaultPath);
    } else {
      setVaultPath("");
      setInspection(null);
      setCopyDestination("");
    }
  }, [isOpen, detectedVaultPath]);

  if (!isOpen) return null;

  const handlePickVault = async () => {
    try {
      const selected = await open({
        multiple: false,
        directory: true,
        title: "Choose your Obsidian vault folder",
      });
      if (!selected) return;
      const chosen = typeof selected === "string" ? selected : selected.path;
      setVaultPath(chosen);
      await inspectPath(chosen);
    } catch (error) {
      addNotification("Could not open folder picker: " + error.message, "error");
    }
  };

  const handlePickDestination = async () => {
    try {
      const selected = await open({
        multiple: false,
        directory: true,
        title: "Choose destination folder for the copied vault",
      });
      if (!selected) return;
      const chosen = typeof selected === "string" ? selected : selected.path;
      setCopyDestination(chosen);
    } catch (error) {
      addNotification("Could not choose destination: " + error.message, "error");
    }
  };

  const handleDismiss = () => {
    if (detectedVaultPath) {
      useSettingsStore.getState().dismissObsidianPrompt(detectedVaultPath);
    }
    onClose();
  };

  const handleImport = async () => {
    if (!vaultPath) return;
    if (mode === "copy" && !copyDestination) {
      addNotification("Choose a destination folder for the copied vault first.", "error");
      return;
    }

    setImporting(true);
    try {
      let targetVaultPath = vaultPath;
      if (mode === "copy") {
        targetVaultPath = await copyObsidianVaultToFolder(vaultPath, copyDestination);
      }

      const config = inspection?.config;
      const settings = useSettingsStore.getState();

      // Apply imported Obsidian settings BEFORE loading so ignorePatterns take effect immediately
      if (config) {
        if (importAttachmentSettings) {
          if (config.attachmentFolder !== null) {
            settings.setAttachmentFolder(config.attachmentFolder);
          }
          settings.setImageLinkStyle(config.imageLinkStyle);
        }

        if (importDailyNotes) {
          settings.setDailyNotesConfig({
            dailyNotesFolder: config.dailyNotesFolder,
            dailyNotesFormat: config.dailyNotesFormat,
            dailyNotesTemplate: config.dailyNotesTemplate,
          });
        }

        const existingIgnore = (settings.ignorePatterns || "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        const mergedIgnore = new Set(existingIgnore);
        for (const pattern of config.ignoreFilters || []) {
          mergedIgnore.add(pattern);
        }
        if (ignoreExcalidraw && config.hasExcalidrawPlugin) {
          mergedIgnore.add("*.excalidraw.md");
        }
        if (mergedIgnore.size > existingIgnore.length) {
          settings.setIgnorePatterns(Array.from(mergedIgnore).join("\n"));
        }

        if (importTheme && config.colorScheme) {
          settings.setTheme(config.colorScheme === "dark" ? "obsidian" : "vault");
        }
      }

      settings.dismissObsidianPrompt(targetVaultPath);
      if (detectedVaultPath) {
        settings.dismissObsidianPrompt(detectedVaultPath);
      }

      if (!isAlreadyOpen || mode === "copy") {
        await loadFolderFromSystem({
          folderPath: targetVaultPath,
          folderName: folderNameOf(targetVaultPath),
        });
      }

      // Pin Obsidian bookmarks after notes are loaded
      let pinnedCount = 0;
      if (importBookmarks && config?.bookmarkPaths?.length) {
        const latestState = useNotesStore.getState();
        const bookmarkIds = resolveBookmarkNoteIds(
          config.bookmarkPaths,
          latestState.items,
          targetVaultPath
        );
        const alreadyPinned = new Set(latestState.pinnedNotes || []);
        for (const id of bookmarkIds) {
          if (!alreadyPinned.has(id)) {
            togglePinNote(id);
            pinnedCount++;
          }
        }
      }

      const summaryParts = [];
      if (config?.attachmentFolder !== null && importAttachmentSettings) {
        summaryParts.push("attachment settings");
      }
      if (config?.dailyNotesFolder && importDailyNotes) {
        summaryParts.push("daily notes");
      }
      if (pinnedCount > 0) {
        summaryParts.push(`${pinnedCount} bookmarked note${pinnedCount === 1 ? "" : "s"}`);
      }

      addNotification(
        summaryParts.length > 0
          ? `Obsidian vault ready — imported ${summaryParts.join(", ")}.`
          : "Obsidian vault opened in Marky.",
        "success"
      );
      onClose();
    } catch (error) {
      console.error("Obsidian import failed:", error);
      addNotification("Import failed: " + (error?.message || String(error)), "error");
    } finally {
      setImporting(false);
    }
  };

  const config = inspection?.config;
  const loadedStats = isAlreadyOpen ? analyzeObsidianNotes(useNotesStore.getState().items) : null;

  return (
    <>
      <div
        className="modal-scrim z-50 animate-fade-in"
        onClick={handleDismiss}
        aria-hidden="true"
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none">
        <div
          ref={dialogRef}
          className="glass-panel modal-panel w-full max-w-[540px] max-h-[86vh] overflow-y-auto pointer-events-auto animate-fade-in"
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-modal="true"
          aria-labelledby="obsidian-import-title"
          tabIndex={-1}
        >
          <div className="modal-header">
            <div className="min-w-0 flex-1">
              <h2 id="obsidian-import-title" className="modal-title">
                {detectedVaultPath ? "Obsidian vault detected" : "Move from Obsidian"}
              </h2>
              <p className="modal-subtitle">
                Open your Obsidian vault directly without modifying{" "}
                <code className="font-mono text-[11px]">.obsidian</code>, or copy it into a fresh
                Marky folder.
              </p>
            </div>
            <button type="button" onClick={handleDismiss} className="icon-btn" aria-label="Close">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.6}
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>

          <div className="modal-body space-y-4">
            {/* Step 1: Vault picker */}
            {!detectedVaultPath && (
              <div>
                <label className="block text-xs font-semibold text-text-secondary mb-1.5">
                  Obsidian vault folder
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    readOnly
                    value={vaultPath}
                    placeholder="Select your Obsidian vault folder…"
                    className="field flex-1 font-mono text-[12px]"
                    dir="auto"
                  />
                  <button type="button" onClick={handlePickVault} className="btn shrink-0">
                    Browse…
                  </button>
                </div>
              </div>
            )}

            {inspecting && (
              <p className="text-[13px] text-text-muted">Reading vault configuration…</p>
            )}

            {vaultPath && !inspecting && inspection && (
              <>
                {/* Vault status badge */}
                <div className="rounded-card bg-item-hover px-3.5 py-3 text-[12.5px] space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-text-primary truncate" dir="auto">
                      {folderNameOf(vaultPath)}
                    </span>
                    <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-accent shrink-0">
                      {inspection.isObsidianVault ? ".obsidian found" : "Markdown folder"}
                    </span>
                  </div>
                  <p className="text-text-secondary leading-relaxed">
                    Marky natively supports Obsidian{" "}
                    <code className="font-mono text-[11px]">[[wikilinks]]</code>,{" "}
                    <code className="font-mono text-[11px]">![[embeds]]</code>, callouts,{" "}
                    <code className="font-mono text-[11px]">==highlights==</code>,{" "}
                    <code className="font-mono text-[11px]">%%comments%%</code>, aliases, nested
                    tags, and Farsi/RTL.
                  </p>
                  {loadedStats && (
                    <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1 text-[11.5px] text-text-muted">
                      <span>{loadedStats.noteCount} notes</span>
                      {loadedStats.wikiLinkCount > 0 && (
                        <span>{loadedStats.wikiLinkCount} wikilinks</span>
                      )}
                      {loadedStats.calloutCount > 0 && (
                        <span>{loadedStats.calloutCount} callouts</span>
                      )}
                      {loadedStats.aliasCount > 0 && <span>{loadedStats.aliasCount} aliases</span>}
                      {loadedStats.rtlNoteCount > 0 && (
                        <span>{loadedStats.rtlNoteCount} Farsi/RTL notes</span>
                      )}
                    </div>
                  )}
                  {config?.hasDataviewPlugin && (
                    <p className="text-[11.5px] text-text-muted pt-1">
                      Note: Dataview / Tasks plugin queries are preserved untouched as code blocks.
                    </p>
                  )}
                </div>

                {/* Mode selector (when not already open) */}
                {!isAlreadyOpen && (
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setMode("in-place")}
                      className={`rounded-card p-3 text-start transition-colors border ${
                        mode === "in-place"
                          ? "border-accent bg-accent/8 text-text-primary"
                          : "border-border bg-item-hover/60 text-text-secondary hover:text-text-primary"
                      }`}
                    >
                      <div className="text-[13px] font-semibold">Open in-place</div>
                      <div className="mt-0.5 text-[11.5px] text-text-muted leading-snug">
                        Non-destructive. Keeps <code className="font-mono">.obsidian</code> intact
                        so you can use both apps.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode("copy")}
                      className={`rounded-card p-3 text-start transition-colors border ${
                        mode === "copy"
                          ? "border-accent bg-accent/8 text-text-primary"
                          : "border-border bg-item-hover/60 text-text-secondary hover:text-text-primary"
                      }`}
                    >
                      <div className="text-[13px] font-semibold">Copy to new folder</div>
                      <div className="mt-0.5 text-[11.5px] text-text-muted leading-snug">
                        Duplicates notes & attachments without{" "}
                        <code className="font-mono">.obsidian</code> or{" "}
                        <code className="font-mono">.trash</code>.
                      </div>
                    </button>
                  </div>
                )}

                {mode === "copy" && !isAlreadyOpen && (
                  <div>
                    <label className="block text-xs font-semibold text-text-secondary mb-1.5">
                      Destination parent folder
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        readOnly
                        value={copyDestination}
                        placeholder="Choose where to copy the vault…"
                        className="field flex-1 font-mono text-[12px]"
                        dir="auto"
                      />
                      <button
                        type="button"
                        onClick={handlePickDestination}
                        className="btn shrink-0"
                      >
                        Choose…
                      </button>
                    </div>
                  </div>
                )}

                {/* Detected Obsidian settings to import */}
                {config && (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-text-secondary">
                      Import settings from <code className="font-mono">.obsidian</code>
                    </div>

                    <label className="flex items-start gap-2.5 text-[12.5px] text-text-primary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={importAttachmentSettings}
                        onChange={(e) => setImportAttachmentSettings(e.target.checked)}
                        className="mt-0.5 accent-[var(--color-accent)]"
                      />
                      <span>
                        <span className="font-medium">Attachments & link style</span>
                        <span className="block text-[11.5px] text-text-muted">
                          Folder:{" "}
                          <code className="font-mono">
                            {config.attachmentFolder ?? "attachments"}
                          </code>{" "}
                          · Style:{" "}
                          <code className="font-mono">
                            {config.imageLinkStyle === "wikilink" ? "![[image.png]]" : "![](path)"}
                          </code>
                        </span>
                      </span>
                    </label>

                    <label className="flex items-start gap-2.5 text-[12.5px] text-text-primary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={importDailyNotes}
                        onChange={(e) => setImportDailyNotes(e.target.checked)}
                        className="mt-0.5 accent-[var(--color-accent)]"
                      />
                      <span>
                        <span className="font-medium">Daily notes</span>
                        <span className="block text-[11.5px] text-text-muted">
                          Folder:{" "}
                          <code className="font-mono">
                            {config.dailyNotesFolder || "(vault root)"}
                          </code>{" "}
                          · Format: <code className="font-mono">{config.dailyNotesFormat}</code>
                        </span>
                      </span>
                    </label>

                    {config.bookmarkPaths.length > 0 && (
                      <label className="flex items-start gap-2.5 text-[12.5px] text-text-primary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={importBookmarks}
                          onChange={(e) => setImportBookmarks(e.target.checked)}
                          className="mt-0.5 accent-[var(--color-accent)]"
                        />
                        <span>
                          <span className="font-medium">
                            Pin {config.bookmarkPaths.length} Obsidian bookmark
                            {config.bookmarkPaths.length === 1 ? "" : "s"}
                          </span>
                          <span className="block text-[11.5px] text-text-muted">
                            Adds your starred/bookmarked notes to Marky&apos;s Pinned list.
                          </span>
                        </span>
                      </label>
                    )}

                    {config.hasExcalidrawPlugin && (
                      <label className="flex items-start gap-2.5 text-[12.5px] text-text-primary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={ignoreExcalidraw}
                          onChange={(e) => setIgnoreExcalidraw(e.target.checked)}
                          className="mt-0.5 accent-[var(--color-accent)]"
                        />
                        <span>
                          <span className="font-medium">
                            Hide Excalidraw drawings from note tree
                          </span>
                          <span className="block text-[11.5px] text-text-muted">
                            Adds <code className="font-mono">*.excalidraw.md</code> to Excluded
                            folders.
                          </span>
                        </span>
                      </label>
                    )}

                    {config.colorScheme && (
                      <label className="flex items-start gap-2.5 text-[12.5px] text-text-primary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={importTheme}
                          onChange={(e) => setImportTheme(e.target.checked)}
                          className="mt-0.5 accent-[var(--color-accent)]"
                        />
                        <span>
                          <span className="font-medium">
                            Match Obsidian&apos;s {config.colorScheme} appearance
                          </span>
                        </span>
                      </label>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="modal-footer">
            <button type="button" onClick={handleDismiss} className="btn">
              {detectedVaultPath ? "Not now" : "Cancel"}
            </button>
            <BusyButton
              onClick={handleImport}
              busy={importing}
              disabled={!vaultPath || inspecting || (mode === "copy" && !copyDestination)}
              className="btn btn-primary"
            >
              {isAlreadyOpen
                ? "Apply Obsidian settings"
                : mode === "copy"
                  ? "Copy & open vault"
                  : "Open Obsidian vault"}
            </BusyButton>
          </div>
        </div>
      </div>
    </>
  );
}

export default ObsidianImportModal;
