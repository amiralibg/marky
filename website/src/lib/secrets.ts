import { createStore } from "./store";

/**
 * Things to find on this page. The footer keeps the list as a Markdown
 * checklist and ticks each one off, in this browser only.
 */
export type SecretId =
  | "source"
  | "link"
  | "vim"
  | "strings"
  | "logo"
  | "console"
  | "print"
  | "note";

export const SECRETS: Array<{ id: SecretId; hint: string; found: string }> = [
  {
    id: "source",
    hint: "This page is a note. Notes have a source.",
    found: "Read the page as Markdown",
  },
  {
    id: "link",
    hint: "You know how to link to a note. Link to this one. No text box needed.",
    found: "Typed [[marky]] into thin air",
  },
  { id: "vim", hint: "Some people arrive and immediately try to leave.", found: "Tried to quit" },
  {
    id: "strings",
    hint: "The lines of the graph are under tension.",
    found: "Played the graph",
  },
  { id: "logo", hint: "The logo is patient, up to a point.", found: "Annoyed the logo" },
  {
    id: "console",
    hint: "There is a function with a familiar name.",
    found: "Looked under the hood",
  },
  { id: "print", hint: "It looks different on paper.", found: "Put it on paper" },
  { id: "note", hint: "There is a pad in the corner. It is blank.", found: "Left a note" },
];

const KEY = "marky-site-secrets";

const load = (): ReadonlySet<SecretId> => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "[]") as SecretId[];
    return new Set(saved.filter((id) => SECRETS.some((secret) => secret.id === id)));
  } catch {
    return new Set();
  }
};

export const secrets = createStore<ReadonlySet<SecretId>>(
  typeof window === "undefined" ? new Set() : load()
);

export const message = createStore<{ text: string; key: number } | null>(null);

/** Say something in the one-line status bar at the bottom of the window. */
export const say = (text: string) => message.set({ text, key: Date.now() });

export function findSecret(id: SecretId) {
  if (secrets.get().has(id)) return false;
  const next = new Set(secrets.get()).add(id);
  secrets.set(next);
  try {
    localStorage.setItem(KEY, JSON.stringify([...next]));
  } catch {
    /* Private window: found for this visit only. */
  }
  const secret = SECRETS.find((item) => item.id === id);
  say(
    next.size === SECRETS.length
      ? `- [x] ${secret?.found}. That was the last one.`
      : `- [x] ${secret?.found}. ${next.size} of ${SECRETS.length}, listed in the footer.`
  );
  return true;
}

export function forgetSecrets() {
  secrets.set(new Set());
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
