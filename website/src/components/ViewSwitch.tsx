import { BookOpen, Code } from "lucide-react";
import { useEffect, useState } from "react";
import { pageView, setPageView } from "../lib/view";

/** The app's view switch, for the page itself. Stays out of the opening. */
export default function ViewSwitch() {
  const view = pageView.use();
  const [past, setPast] = useState(false);
  useEffect(() => {
    const onScroll = () => setPast(window.scrollY > 320);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  const shown = past || view === "source";
  return (
    <div
      className="view-switch"
      data-shown={shown || undefined}
      // React 18 has no `inert` prop and passes unknown attributes through.
      {...(shown ? {} : { inert: "" })}
    >
      <div className="seg frost" role="group" aria-label="View this page as">
        <button
          type="button"
          className="seg-btn"
          aria-pressed={view === "source"}
          onClick={() => setPageView("source")}
        >
          <Code size={14} aria-hidden /> Source
        </button>
        <button
          type="button"
          className="seg-btn"
          aria-pressed={view === "read"}
          onClick={() => setPageView("read")}
        >
          <BookOpen size={14} aria-hidden /> Read
        </button>
      </div>
    </div>
  );
}
