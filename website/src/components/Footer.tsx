import { Check } from "lucide-react";
import BuiltBy from "./BuiltBy";
import { GITHUB_REPO_URL } from "../lib/releases";
import { Link } from "../lib/router";
import { forgetSecrets, secrets, SECRETS } from "../lib/secrets";

/** What is hidden on this page, kept the way everything else here is. */
function SecretsNote() {
  const found = secrets.use();
  const all = found.size === SECRETS.length;
  return (
    <details className="secrets-note">
      <summary>
        <span className="font-mono text-[13px]">secrets.md</span>
        <span className="text-[13px] text-ink-faint">
          {found.size} of {SECRETS.length} found
        </span>
      </summary>
      <ul>
        {SECRETS.map((secret) => {
          const done = found.has(secret.id);
          return (
            <li key={secret.id} data-done={done || undefined}>
              <i aria-hidden>{done && <Check size={12} strokeWidth={3} />}</i>
              <span>
                <span className="sr-only">{done ? "Found: " : "Hint: "}</span>
                {done ? secret.found : secret.hint}
              </span>
            </li>
          );
        })}
      </ul>
      {all && (
        <p>
          That is the whole vault. Thank you for looking this closely.{" "}
          <button type="button" className="marky-link" onClick={forgetSecrets}>
            Hide them again
          </button>
        </p>
      )}
    </details>
  );
}

export default function Footer() {
  return (
    <footer className="relative z-[1]">
      <div className="mx-auto max-w-[1280px] px-6 pb-24 pt-14 md:px-10">
        <div className="flex flex-col gap-10 md:flex-row md:justify-between">
          <div>
            <p className="max-w-[28rem] text-[15px] leading-7 text-ink-soft">
              Markdown notes that live in a folder on your own disk. MIT licensed, and every
              installer comes in under 10 MB.
            </p>
            <BuiltBy className="mt-5" />
            <div className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-[14px] text-ink-soft">
              {/* Written against `/` rather than as bare fragments: the footer
                  is on every page, and a bare `#download` on the changelog does
                  nothing. */}
              <Link to="/#download" className="hover:text-ink">
                Download
              </Link>
              <Link to="/changelog" className="hover:text-ink">
                Changelog
              </Link>
              <Link to="/#graph" className="hover:text-ink">
                Graph
              </Link>
              <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer" className="hover:text-ink">
                GitHub
              </a>
              <a
                href={`${GITHUB_REPO_URL}/blob/main/LICENSE`}
                target="_blank"
                rel="noreferrer"
                className="hover:text-ink"
              >
                License
              </a>
            </div>
          </div>
          <SecretsNote />
        </div>
        <p className="wordmark" aria-hidden>
          <span>[[</span>Marky<span>]]</span>
        </p>
      </div>
    </footer>
  );
}
