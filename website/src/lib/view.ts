import { flushSync } from "react-dom";
import { prefersReducedMotion } from "./motion";
import { findSecret } from "./secrets";
import { createStore } from "./store";

export type PageView = "read" | "source";

/** Whether the home page shows itself, or the Markdown it could be written as. */
export const pageView = createStore<PageView>("read");

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<void> };
};

export function setPageView(next: PageView) {
  if (pageView.get() === next) return;
  const root = document.documentElement;
  const update = () => {
    flushSync(() => pageView.set(next));
    window.scrollTo({ top: 0, behavior: "instant" });
  };
  const doc = document as ViewTransitionDocument;
  if (doc.startViewTransition && !prefersReducedMotion()) {
    root.dataset.wipe = next;
    doc.startViewTransition(update).finished.finally(() => delete root.dataset.wipe);
  } else {
    update();
  }
  if (next === "source") findSecret("source");
}
