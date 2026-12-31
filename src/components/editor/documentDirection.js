import { Facet, StateField } from "@codemirror/state";
import { detectDocumentDirection } from "../../utils/bidi";
import { numeralStyle } from "../../utils/bidiDom";

// How much of the note `detectDocumentDirection` reads.
const SAMPLE = 12000;

/** "auto", or the direction the note or the settings force on every block. */
export const textDirectionFacet = Facet.define({
  combine: (values) => values[values.length - 1] || "auto",
});

/**
 * The direction the note as a whole runs in, the tie-breaker for blocks that
 * mix scripts evenly. Shared by everything in the editor that lays out text.
 */
const read = (doc) => {
  const sample = doc.sliceString(0, SAMPLE);
  return { direction: detectDocumentDirection(sample), numerals: numeralStyle(sample) };
};

export const documentDirectionField = StateField.define({
  create: (state) => read(state.doc),
  update(value, tr) {
    if (!tr.docChanged) return value;
    let inSample = false;
    tr.changes.iterChangedRanges((from) => {
      if (from < SAMPLE) inSample = true;
    });
    return inSample ? read(tr.newDoc) : value;
  },
});

/** The forced direction, or null in "auto". */
export const forcedDirection = (state) => {
  const value = state.facet(textDirectionFacet);
  return value === "rtl" || value === "ltr" ? value : null;
};

/** What a mixed block falls back on. */
export const contextDirection = (state) =>
  forcedDirection(state) ?? state.field(documentDirectionField, false)?.direction ?? null;

/** The digits the note counts in, when they are not the Latin ones. */
export const noteNumerals = (state) => state.field(documentDirectionField, false)?.numerals ?? null;
