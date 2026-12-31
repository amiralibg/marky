/**
 * A note's id is made from its path, so saving a scratch note, renaming a note
 * or moving it gives the *same* note a new id. The editor has to tell that
 * apart from opening another note: one keeps the cursor and the undo history,
 * the other must never share them.
 *
 * One slot, for the note that is open. It is read once and then forgotten, so
 * a path that is used again later cannot be mistaken for the note that left it.
 */
let pending = null;

/** The open note `from` is about to be known as `to`. */
export const noteRenamed = (from, to) => {
  if (from && to && from !== to) pending = { from, to };
};

/** Whether going from `from` to `to` is the same note under a new id. */
export const takeNoteRename = (from, to) => {
  const same = Boolean(pending) && pending.from === from && pending.to === to;
  pending = null;
  return same;
};
