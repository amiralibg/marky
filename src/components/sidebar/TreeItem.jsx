import { memo, useMemo, useState, useRef, useEffect } from "react";
import useNotesStore from "../../store/notesStore";
import useSettingsStore from "../../store/settingsStore";
import useUIStore from "../../store/uiStore";
import { sortSidebarItems } from "../../utils/sidebarSort";
import { isHtmlDocument } from "../../utils/documentKind";

const TreeItem = ({
  item,
  level = 0,
  onContextMenu,
  draggedItem,
  setDraggedItem,
  onItemMove,
  filteredItems,
  onSelect,
  onSetDropTarget,
  onClearDropTarget,
  dropTargetFolderId,
  internalDropTargetId,
  setInternalDropTargetId,
  isExternalDragging,
  onRequestDelete,
  onMoveItemOut,
  onMoveItemIn,
  reorderTarget,
  setReorderTarget,
  onReorder,
  selectedIds,
  onRowActivate,
  renderChildren = true,
  treeIndex = null,
  virtualTree = null,
  isCut = false,
  onCut,
  onCopy,
  onPaste,
  onSelectAll,
  requestRename = false,
  onRenameHandled,
}) => {
  const isFolder = item.type === "folder";
  const isSelected = useNotesStore((s) => !isFolder && s.currentNoteId === item.id);
  const isExpanded = useNotesStore((s) => isFolder && s.expandedFolders.includes(item.id));
  const isItemPinned = useNotesStore((s) => !isFolder && s.pinnedNotes.includes(item.id));
  const backlinksCount = useNotesStore((s) => (!isFolder ? s.getBacklinkCount(item.id) : 0));
  const toggleFolder = useNotesStore((s) => s.toggleFolder);
  const selectNote = useNotesStore((s) => s.selectNote);
  const getChildren = useNotesStore((s) => s.getChildren);
  const renameItem = useNotesStore((s) => s.renameItem);
  const sidebarDensity = useSettingsStore((state) => state.sidebarDensity);
  const showSidebarMetadata = useSettingsStore((state) => state.showSidebarMetadata);
  const addNotification = useUIStore((state) => state.addNotification);

  const [isRenaming, setIsRenaming] = useState(false);
  const [renamingValue, setRenamingValue] = useState(item.name);
  const autoExpandTimeoutRef = useRef(null);
  const isDraggingRef = useRef(false);
  const dragStartTimeRef = useRef(null);

  const isHtml = !isFolder && isHtmlDocument(item);

  // Use filtered children if search is active (O(1) set lookup instead of O(N^2) .some())
  const filteredIdSet = useMemo(
    () => (filteredItems ? new Set(filteredItems.map((fi) => fi.id)) : null),
    [filteredItems]
  );
  const allChildren = isFolder ? getChildren(item.id) : [];
  const children = filteredIdSet
    ? allChildren.filter((child) => filteredIdSet.has(child.id))
    : allChildren;

  // Part of a Ctrl/Cmd- or Shift-click selection. Notes and folders alike, since
  // a selection is something you delete or drag, not something you open.
  const isMultiSelected = Boolean(selectedIds?.has(item.id));
  const isBeingDragged = draggedItem?.id === item.id;

  // Get cached tags from store
  const noteTags = item.type === "note" ? item.tags || [] : [];

  // Helper to check if target is a descendant of source
  function isDescendantOf(targetId, sourceId, getChildrenFn) {
    const childrenOfSource = getChildrenFn(sourceId);
    for (const child of childrenOfSource) {
      if (child.id === targetId) return true;
      if (child.type === "folder" && isDescendantOf(targetId, child.id, getChildrenFn)) {
        return true;
      }
    }
    return false;
  }

  const canDrop =
    isFolder &&
    draggedItem &&
    draggedItem.id !== item.id &&
    !isDescendantOf(item.id, draggedItem.id, getChildren);

  // Drop at a row edge to place the dragged item as a sibling of this row.
  // Same parent => reorder in place; different parent => move into this row's
  // parent (e.g. dropping at the edge of a root item moves the item to root).
  const canReorder =
    draggedItem &&
    draggedItem.id !== item.id &&
    !isDescendantOf(item.id, draggedItem.id, getChildren);

  // Determine if this folder is the current external drop target
  const isExternalDropTarget = isFolder && dropTargetFolderId === item.id && isExternalDragging;

  // Only one folder is highlighted at a time (shared target from the sidebar)
  const isInternalDropTarget = canDrop && internalDropTargetId === item.id;

  // Show visual feedback for internal drag or external drop target
  const showDropHighlight = isInternalDropTarget || isExternalDropTarget;
  const isCompactDensity = sidebarDensity === "compact";
  const isSpaciousDensity = sidebarDensity === "spacious";
  // Rows are 28 / 32 / 40px with a 1px gap; `TREE_ROW_HEIGHTS` in the
  // sidebar must stay in step for the virtualised tree.
  const rowDensityClass = isCompactDensity
    ? "pe-2 my-px min-h-7"
    : isSpaciousDensity
      ? "pe-2.5 my-px min-h-10"
      : "pe-2.5 my-px min-h-8";
  const nameDensityClass = isCompactDensity
    ? "text-[13px] leading-[1.4]"
    : isSpaciousDensity
      ? "text-[14px] leading-5"
      : "text-[13.5px] leading-5";
  const chevronClass = "w-3 h-3 me-1.5";
  const iconClass = isCompactDensity ? "w-3.5 h-3.5 me-2" : "w-4 h-4 me-2.5";
  const showInlineMetadata = showSidebarMetadata && !isCompactDensity;

  // Auto-expand folder when it's an external drop target
  useEffect(() => {
    if (isExternalDropTarget && isFolder && !isExpanded) {
      // Clear any existing timeout
      if (autoExpandTimeoutRef.current) {
        clearTimeout(autoExpandTimeoutRef.current);
      }
      // Auto-expand after 600ms of hovering
      autoExpandTimeoutRef.current = setTimeout(() => {
        toggleFolder(item.id);
      }, 600);
    }

    return () => {
      if (autoExpandTimeoutRef.current) {
        clearTimeout(autoExpandTimeoutRef.current);
        autoExpandTimeoutRef.current = null;
      }
    };
  }, [isExternalDropTarget, isFolder, isExpanded, item.id, toggleFolder]);

  const handleMouseDown = (e) => {
    if (isRenaming) return;
    if (e.button !== 0) return;

    // Captured here because the click is decided on mouseup, by which time the
    // original event — and its modifier keys — is gone.
    const modifiers = { meta: e.metaKey || e.ctrlKey, shift: e.shiftKey };

    isDraggingRef.current = false;
    dragStartTimeRef.current = Date.now();

    const startX = e.clientX;
    const startY = e.clientY;
    const dragThreshold = 5;

    const handleMouseMove = (moveEvent) => {
      const deltaX = Math.abs(moveEvent.clientX - startX);
      const deltaY = Math.abs(moveEvent.clientY - startY);

      if (!isDraggingRef.current && (deltaX > dragThreshold || deltaY > dragThreshold)) {
        isDraggingRef.current = true;
        setDraggedItem(item);
      }
    };

    const handleMouseUp = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);

      const dragDuration = Date.now() - dragStartTimeRef.current;

      if (isDraggingRef.current) {
        setTimeout(() => {
          setDraggedItem(null);
          isDraggingRef.current = false;
        }, 100);
      } else if (dragDuration < 300) {
        handleClick(modifiers);
      }
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  const handleClick = async (modifiers = {}) => {
    if (isDraggingRef.current) return;

    // Ctrl/Cmd- and Shift-click build a selection instead of opening anything —
    // opening a note on a Shift-click would fight the range you are selecting.
    if (onRowActivate?.(item, modifiers)) return;

    if (isFolder) {
      toggleFolder(item.id);
    } else {
      selectNote(item.id);
      if (onSelect) onSelect();
    }
  };

  const handleRename = async () => {
    const trimmed = renamingValue.trim();
    if (!trimmed) {
      setIsRenaming(false);
      return;
    }

    try {
      await renameItem(item.id, trimmed);
      addNotification(
        `${item.type === "note" ? "Note" : "Folder"} renamed successfully`,
        "success"
      );
    } catch (error) {
      console.error("Failed to rename item:", error);
      addNotification("Failed to rename: " + error.message, "error");
      setRenamingValue(item.name);
    }

    setIsRenaming(false);
  };

  const beginRename = () => {
    setRenamingValue(item.name);
    setIsRenaming(true);
  };

  // A freshly created row arrives with a rename request attached: it opens its
  // name field immediately, the way the VS Code explorer names what you create.
  useEffect(() => {
    if (!requestRename || isRenaming) return;
    beginRename();
    onRenameHandled?.();
  }, [requestRename]);

  const handleRenameKeyDown = (e) => {
    if (e.key === "Enter") {
      handleRename();
    } else if (e.key === "Escape") {
      setRenamingValue(item.name);
      setIsRenaming(false);
    }
  };

  const getVisibleTreeRows = (currentRow) => {
    const treeRoot = currentRow.closest("[data-sidebar-tree-root='true']") || document;
    return Array.from(treeRoot.querySelectorAll("[data-treeitem-row='true']"));
  };

  const focusTreeRowByOffset = (currentRow, offset) => {
    if (virtualTree) {
      virtualTree.focusIndex(virtualTree.index + offset);
      return;
    }

    const rows = getVisibleTreeRows(currentRow);
    const currentIndex = rows.indexOf(currentRow);
    if (currentIndex === -1) return;
    const nextIndex = Math.max(0, Math.min(rows.length - 1, currentIndex + offset));
    rows[nextIndex]?.focus();
  };

  const focusTreeBoundary = (currentRow, direction) => {
    if (virtualTree) {
      virtualTree.focusIndex(direction === "start" ? 0 : virtualTree.rows.length - 1);
      return;
    }

    const rows = getVisibleTreeRows(currentRow);
    if (rows.length === 0) return;
    (direction === "start" ? rows[0] : rows[rows.length - 1])?.focus();
  };

  const focusParentTreeRow = (currentRow) => {
    if (virtualTree) {
      const currentLevel = virtualTree.rows[virtualTree.index]?.level ?? 0;
      for (let i = virtualTree.index - 1; i >= 0; i -= 1) {
        if ((virtualTree.rows[i]?.level ?? 0) < currentLevel) {
          virtualTree.focusIndex(i);
          return;
        }
      }
      return;
    }

    const rows = getVisibleTreeRows(currentRow);
    const currentIndex = rows.indexOf(currentRow);
    if (currentIndex <= 0) return;

    const currentLevel = Number.parseInt(currentRow.dataset.level || "0", 10);
    for (let i = currentIndex - 1; i >= 0; i -= 1) {
      const candidateLevel = Number.parseInt(rows[i].dataset.level || "0", 10);
      if (candidateLevel < currentLevel) {
        rows[i].focus();
        return;
      }
    }
  };

  const handleRowKeyDown = (e) => {
    if (isRenaming) return;

    // Escape drops a multi-row selection, the way it does in every file browser.
    if (e.key === "Escape" && isMultiSelected) {
      e.preventDefault();
      onRowActivate?.(item, { clear: true });
      return;
    }

    if (e.key === "F2") {
      e.preventDefault();
      beginRename();
      return;
    }

    // Tree-level edit shortcuts. They only fire when a tree row has focus, so
    // the same keys keep working as text shortcuts inside the editor.
    const cmd = e.metaKey || e.ctrlKey;
    if (cmd && !e.altKey && !e.shiftKey) {
      const key = e.key.toLowerCase();
      if (key === "x" && onCut) {
        e.preventDefault();
        onCut(item);
        return;
      }
      if (key === "c" && onCopy) {
        e.preventDefault();
        onCopy(item);
        return;
      }
      if (key === "v" && onPaste) {
        e.preventDefault();
        onPaste(item);
        return;
      }
      if (key === "a" && onSelectAll) {
        e.preventDefault();
        onSelectAll(item);
        return;
      }
    }

    if (e.key === "Delete" || e.key === "Backspace") {
      const isTextInputTarget =
        e.target instanceof HTMLElement &&
        e.target.closest("input, textarea, [contenteditable='true']");
      if (!isTextInputTarget && onRequestDelete) {
        e.preventDefault();
        onRequestDelete(item);
        return;
      }
    }

    if (e.altKey && e.shiftKey && e.key === "ArrowLeft") {
      e.preventDefault();
      onMoveItemOut?.(item);
      return;
    }

    if (e.altKey && e.shiftKey && e.key === "ArrowRight") {
      e.preventDefault();
      onMoveItemIn?.(item, e.currentTarget, virtualTree?.index ?? null);
      return;
    }

    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        focusTreeRowByOffset(e.currentTarget, 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        focusTreeRowByOffset(e.currentTarget, -1);
        break;
      case "Home":
        e.preventDefault();
        focusTreeBoundary(e.currentTarget, "start");
        break;
      case "End":
        e.preventDefault();
        focusTreeBoundary(e.currentTarget, "end");
        break;
      case "ArrowRight":
        e.preventDefault();
        if (isFolder && !isExpanded) {
          toggleFolder(item.id);
        } else {
          focusTreeRowByOffset(e.currentTarget, 1);
        }
        break;
      case "ArrowLeft":
        e.preventDefault();
        if (isFolder && isExpanded) {
          toggleFolder(item.id);
        } else {
          focusParentTreeRow(e.currentTarget);
        }
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        handleClick({ meta: e.metaKey || e.ctrlKey, shift: e.shiftKey });
        break;
      default:
        break;
    }
  };

  const handleRowFocus = (e) => {
    if (!virtualTree) {
      e.currentTarget.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  };

  const scheduleAutoExpand = () => {
    if (!isFolder || isExpanded || autoExpandTimeoutRef.current) return;
    // Folder opens after a short hover hold so you can drop inside (motion spec 1c).
    autoExpandTimeoutRef.current = setTimeout(() => {
      toggleFolder(item.id);
      autoExpandTimeoutRef.current = null;
    }, 500);
  };

  const cancelAutoExpand = () => {
    if (autoExpandTimeoutRef.current) {
      clearTimeout(autoExpandTimeoutRef.current);
      autoExpandTimeoutRef.current = null;
    }
  };

  // While dragging, decide between "nest into folder" (mid-row of a folder)
  // and "reorder before/after" (row edges, among same-parent siblings).
  const handleRowDragOver = (e) => {
    if (!draggedItem || isBeingDragged) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const fraction = rect.height ? (e.clientY - rect.top) / rect.height : 0.5;

    if (canDrop && fraction > 0.3 && fraction < 0.7) {
      setInternalDropTargetId?.(item.id);
      setReorderTarget?.(null);
      scheduleAutoExpand();
      return;
    }

    cancelAutoExpand();
    setInternalDropTargetId?.(null);

    if (canReorder) {
      setReorderTarget?.({ id: item.id, position: fraction < 0.5 ? "before" : "after" });
    } else {
      setReorderTarget?.(null);
    }
  };

  const handleMouseLeave = () => {
    cancelAutoExpand();
  };

  const handleMouseUp = (e) => {
    if (!draggedItem) return;

    if (reorderTarget?.id === item.id && canReorder) {
      e.stopPropagation();
      onReorder?.(draggedItem, item, reorderTarget.position);
    } else if (canDrop && internalDropTargetId === item.id) {
      e.stopPropagation();
      onItemMove(draggedItem, item);
    }

    setInternalDropTargetId?.(null);
    setReorderTarget?.(null);
    cancelAutoExpand();
  };

  const handleDoubleClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    beginRename();
  };

  const metadataParts = [];
  if (isFolder) {
    metadataParts.push(isExpanded ? "expanded" : "collapsed");
    if (children.length > 0) {
      metadataParts.push(`${children.length} item${children.length !== 1 ? "s" : ""}`);
    }
  } else {
    if (isSelected) metadataParts.push("selected");
    // The pin marker is navigation, not decoration — a pinned note's whole
    // point is being findable, so it shows whether or not the optional
    // metadata (tags, backlink counts) is enabled.
    if (isItemPinned) metadataParts.push("pinned");
    if (backlinksCount > 0) {
      metadataParts.push(`${backlinksCount} backlink${backlinksCount !== 1 ? "s" : ""}`);
    }
    if (noteTags.length > 0) {
      metadataParts.push(`tags ${noteTags.join(", ")}`);
    }
  }
  if (isMultiSelected) metadataParts.push("in selection");
  const treeItemLabel = `${isFolder ? "Folder" : isHtml ? "HTML document" : "Note"} ${item.name}${
    metadataParts.length ? `, ${metadataParts.join(", ")}` : ""
  }`;

  const showReorderBar = reorderTarget?.id === item.id && canReorder;
  const gapBefore = showReorderBar && reorderTarget.position === "before";
  const gapAfter = showReorderBar && reorderTarget.position === "after";

  return (
    <div
      className={`relative ${isBeingDragged ? "opacity-40" : ""}`}
      style={{ transition: "opacity 200ms ease" }}
    >
      {/* Insertion line — 3px accent bar shown ONLY at the current drop target.
          Rendered conditionally (no fade) so dragging never leaves a trail of
          lines. Sits in the row gap without shifting layout, so the row itself
          stays under the cursor and the drop always lands. */}
      {showReorderBar && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute end-2 z-10 h-[2.5px] rounded-full bg-accent"
          style={{
            insetInlineStart: `${level * 16 + 12}px`,
            top: gapBefore ? "-1.5px" : "auto",
            bottom: gapAfter ? "-1.5px" : "auto",
            boxShadow: "0 0 0 2px var(--color-bg-sidebar)",
          }}
        />
      )}
      <div
        className={`
          group/row flex items-center select-none relative rounded-control font-medium
          ${isCut ? "opacity-50" : ""}
          ${rowDensityClass} transition-[background-color,color] duration-140
          ${
            showDropHighlight || isMultiSelected
              ? "bg-accent-dim text-text-primary"
              : isSelected
                ? "bg-pill text-text-primary font-semibold"
                : `text-text-secondary ${!isBeingDragged && !isRenaming ? "hover:bg-item-hover hover:text-text-primary" : ""}`
          }
          ${!isBeingDragged && !isRenaming ? "cursor-pointer" : ""}
          ${isBeingDragged ? "cursor-grabbing" : "cursor-grab"}
          focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/50
        `}
        style={{
          paddingInlineStart: `${level * 16 + 8}px`,
        }}
        data-treeitem-row="true"
        data-tree-index={treeIndex ?? undefined}
        data-item-id={item.id}
        data-level={level}
        {...(isFolder
          ? {
              "data-folder-id": item.id,
              "data-folder-path": item.filePath,
              "data-folder-name": item.name,
            }
          : {})}
        tabIndex={isRenaming ? -1 : 0}
        role="treeitem"
        aria-expanded={isFolder ? isExpanded : undefined}
        aria-label={treeItemLabel}
        aria-level={level + 1}
        aria-selected={isMultiSelected || (!isFolder ? isSelected : undefined)}
        onMouseDown={handleMouseDown}
        onKeyDown={handleRowKeyDown}
        onFocus={handleRowFocus}
        onMouseMove={draggedItem ? handleRowDragOver : undefined}
        onMouseLeave={handleMouseLeave}
        onMouseUp={handleMouseUp}
        onDoubleClick={handleDoubleClick}
        onContextMenu={(e) => onContextMenu(e, item)}
        title={item.filePath || item.name}
      >
        {/* Chevron — always rendered to keep icon alignment; invisible for notes */}
        <svg
          className={`${chevronClass} shrink-0 text-text-muted motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-soft rtl:-scale-x-100 ${
            isFolder ? (isExpanded ? "rotate-90" : "") : "opacity-0"
          }`}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path d="M9 6l6 6-6 6" />
        </svg>

        {/* Icon */}
        {isFolder ? (
          <svg
            className={`${iconClass} shrink-0 transition-colors ${showDropHighlight ? "text-accent" : ""}`}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
          </svg>
        ) : (
          <div className="flex items-center shrink-0">
            {/* The selected note's icon takes the accent — the row's one mark
                of colour. */}
            <svg
              className={`${iconClass} ${isSelected ? "text-accent" : ""}`}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z" />
              {/* An HTML document's sheet carries angle brackets instead of lines. */}
              <path
                d={
                  isHtml
                    ? "M14 3.5V8h4.5M10.5 12 8.5 14.2l2 2.3M13.5 12l2 2.2-2 2.3"
                    : "M14 3.5V8h4.5M9 12.5h6M9 16h4"
                }
              />
            </svg>
            {isItemPinned && (
              <svg
                className={`${isCompactDensity ? "w-2.5 h-2.5 me-0.5" : "w-3 h-3 me-1"} text-text-muted`}
                fill="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
              </svg>
            )}
          </div>
        )}

        {/* Name */}
        {isRenaming ? (
          <input
            type="text"
            dir="auto"
            value={renamingValue}
            onChange={(e) => setRenamingValue(e.target.value)}
            onBlur={handleRename}
            onKeyDown={handleRenameKeyDown}
            className="flex-1 min-w-0 h-6 bg-bg-editor text-text-primary px-2 rounded-control outline-none shadow-[0_0_0_1px_var(--color-border-light)] focus:shadow-[0_0_0_2px_var(--color-accent)] text-[13.5px]"
            aria-label={`Rename ${item.type} ${item.name}`}
            autoFocus
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <>
            {/* The name wins every width contest: badges and tags shrink and
                clip before it does (tags at 100× the rate), so a tagged note
                never collapses to its first letter. */}
            <span
              dir="auto"
              className={`flex-[1_1_auto] min-w-0 ${nameDensityClass} truncate`}
              title={item.filePath || item.name}
            >
              {item.name}
            </span>

            {/* The kind, in small mono, so an HTML document reads apart from a
                note of the same name. */}
            {isHtml && (
              <span className="ms-2 shrink-0 font-mono text-[10px] font-medium text-text-muted">
                html
              </span>
            )}

            {/* Backlinks badge */}
            {showInlineMetadata && item.type === "note" && backlinksCount > 0 && (
              <div
                className={`${isSpaciousDensity ? "ms-3 rounded-full bg-item-hover px-1.5 py-0.5" : "ms-2"} flex items-center gap-0.5 shrink-0`}
                title={`${backlinksCount} backlink${backlinksCount !== 1 ? "s" : ""}`}
              >
                <svg
                  className="w-3 h-3 text-text-muted"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
                  />
                </svg>
                <span className="text-[11.5px] text-text-muted font-medium">{backlinksCount}</span>
              </div>
            )}

            {/* Tags */}
            {showInlineMetadata && item.type === "note" && noteTags.length > 0 && (
              <div
                className={`${isSpaciousDensity ? "gap-1.5 ms-3" : "gap-1 ms-2"} flex min-w-0 flex-[0_100_auto] items-center overflow-hidden`}
              >
                {noteTags.slice(0, 2).map((tag) => (
                  <span
                    key={tag}
                    className="shrink-0 whitespace-nowrap text-[11px] font-normal text-text-muted"
                    title={`#${tag}`}
                  >
                    #{tag}
                  </span>
                ))}
                {noteTags.length > 2 && (
                  <span className="text-[11px] font-normal text-text-muted">
                    +{noteTags.length - 2}
                  </span>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Children */}
      {renderChildren && isFolder && isExpanded && (
        <div role="group">
          {sortSidebarItems(
            children,
            "name-asc",
            false,
            new Set(
              children
                .filter(
                  (child) => child.type === "note" && useNotesStore.getState().isPinned(child.id)
                )
                .map((child) => child.id)
            )
          ).map((child) => (
            <TreeItem
              key={child.id}
              item={child}
              level={level + 1}
              onContextMenu={onContextMenu}
              draggedItem={draggedItem}
              setDraggedItem={setDraggedItem}
              onItemMove={onItemMove}
              filteredItems={filteredItems}
              onSelect={onSelect}
              onSetDropTarget={onSetDropTarget}
              onClearDropTarget={onClearDropTarget}
              dropTargetFolderId={dropTargetFolderId}
              internalDropTargetId={internalDropTargetId}
              setInternalDropTargetId={setInternalDropTargetId}
              isExternalDragging={isExternalDragging}
              onRequestDelete={onRequestDelete}
              onMoveItemOut={onMoveItemOut}
              onMoveItemIn={onMoveItemIn}
              reorderTarget={reorderTarget}
              setReorderTarget={setReorderTarget}
              onReorder={onReorder}
              selectedIds={selectedIds}
              onRowActivate={onRowActivate}
              renderChildren={renderChildren}
              // Only the clipboard rows themselves dim — not their children.
              isCut={false}
              onCut={onCut}
              onCopy={onCopy}
              onPaste={onPaste}
              onSelectAll={onSelectAll}
              requestRename={false}
              onRenameHandled={onRenameHandled}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export default memo(TreeItem);
