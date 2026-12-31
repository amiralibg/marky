import { useState } from "react";
import { Link } from "../lib/router";

/** A page that does not exist is a link to a note nobody has written yet. */
export default function NotFound() {
  const [writing, setWriting] = useState(false);
  const name =
    decodeURIComponent(window.location.pathname.replace(/^\/+|\/+$/g, "")) || "this page";
  return (
    <main className="section-x py-24 md:py-32">
      <h1 className="display max-w-[18ch] break-words text-[clamp(36px,7vw,72px)]">
        <span className="hero-bracket">[[</span>
        <bdi className="missing-link">{name}</bdi>
        <span className="hero-bracket">]]</span>
      </h1>
      <p className="lede mt-6 max-w-[32rem]">
        A link to a note that does not exist yet. In Marky you would click it and start writing. You
        can here too, though nothing you write leaves this page.
      </p>
      {writing ? (
        <textarea
          autoFocus
          defaultValue={`# ${name}\n\n`}
          aria-label={`A new note called ${name}`}
          onFocus={(event) => {
            const end = event.target.value.length;
            event.target.setSelectionRange(end, end);
          }}
          className="missing-note paper-surface"
          dir="auto"
        />
      ) : null}
      <div className="mt-8 flex flex-wrap gap-3 text-[14px]">
        <Link
          to="/"
          className="btn-accent inline-flex h-11 items-center rounded-pill px-5 font-medium"
        >
          Back to the start
        </Link>
        {!writing && (
          <button type="button" className="chip !min-h-11 !px-5" onClick={() => setWriting(true)}>
            Create the note
          </button>
        )}
      </div>
    </main>
  );
}
