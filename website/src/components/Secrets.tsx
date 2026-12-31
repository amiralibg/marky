import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { prefersReducedMotion } from "../lib/motion";
import { findSecret, message, say, secrets, SECRETS } from "../lib/secrets";
import { siteMarkdown } from "../lib/siteMarkdown";
import { applyTheme } from "../lib/theme";
import { setPageView } from "../lib/view";

declare global {
  interface Window {
    marky?: () => string;
  }
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** Brackets falling past the page, in the page's own ink. */
export function rain(count = 46) {
  if (prefersReducedMotion()) return;
  const layer = document.createElement("div");
  layer.className = "rain";
  layer.setAttribute("aria-hidden", "true");
  document.body.append(layer);
  for (let i = 0; i < count; i++) {
    const drop = document.createElement("span");
    drop.textContent = Math.random() < 0.5 ? "[[" : "]]";
    drop.style.left = `${Math.random() * 100}%`;
    drop.style.fontSize = `${20 + Math.random() * 54}px`;
    if (i % 3 === 0) drop.dataset.accent = "";
    layer.append(drop);
    const spin = (Math.random() - 0.5) * 220;
    drop.animate(
      [
        { transform: "translateY(-15vh) rotate(0deg)" },
        { transform: `translateY(115vh) rotate(${spin}deg)` },
      ],
      {
        duration: 1900 + Math.random() * 1800,
        delay: Math.random() * 900,
        easing: "cubic-bezier(0.4, 0, 0.9, 0.7)",
        fill: "both",
      }
    );
  }
  window.setTimeout(() => layer.remove(), 4800);
}

/** Runs a `:` command. Returns what vim would print. */
function runCommand(raw: string, quit: () => void): string | null {
  const command = raw.trim().replace(/^set\s+/, "");
  if (/^(q|quit|qa|x|wq|wqa|q!|qa!|quit!)$/.test(command)) findSecret("vim");
  switch (command) {
    case "":
      return null;
    case "q":
    case "quit":
    case "qa":
      return "E37: You have not downloaded it yet (add ! to override)";
    case "q!":
    case "qa!":
    case "quit!":
      quit();
      return null;
    case "w":
    case "wq":
    case "wqa":
    case "x":
      return `"marky.md" ${siteMarkdown().split("\n").length}L written. Still here, though.`;
    case "rtl":
    case "ltr":
      document.documentElement.dir = command;
      return command === "rtl" ? "از راست به چپ. برای برگشت: \u2066:ltr\u2069" : "Left to right.";
    case "source":
    case "e marky.md":
      setPageView("source");
      return null;
    case "read":
      setPageView("read");
      return null;
    case "dark":
    case "light":
      applyTheme(command);
      return `background=${command}`;
    case "smile":
      return ":)";
    case "emacs":
      return "E492: We do not do that here.";
    case "help":
    case "h":
      return ":q  :wq  :source  :rtl  :dark  :light  :smile";
    default:
      return `E492: Not an editor command: ${command.slice(0, 40)}`;
  }
}

function CommandLine({ onClose, onQuit }: { onClose: () => void; onQuit: () => void }) {
  const [value, setValue] = useState("");
  return (
    <form
      className="vim-line frost"
      onSubmit={(event) => {
        event.preventDefault();
        const reply = runCommand(value, onQuit);
        onClose();
        if (reply) say(reply);
      }}
    >
      <label className="flex items-center font-mono text-[14px]">
        <span aria-hidden>:</span>
        <span className="sr-only">Editor command</span>
        <input
          autoFocus
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" || (event.key === "Backspace" && !value)) onClose();
          }}
          onBlur={onClose}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
        />
      </label>
    </form>
  );
}

/** What is left after `:q!`. Any key, or a click, comes back. */
function Shell({ onBack }: { onBack: () => void }) {
  useEffect(() => {
    const ready = window.setTimeout(() => {
      window.addEventListener("keydown", onBack, { once: true });
    }, 250);
    return () => {
      window.clearTimeout(ready);
      window.removeEventListener("keydown", onBack);
    };
  }, [onBack]);
  return createPortal(
    <button type="button" className="shell" onClick={onBack} autoFocus>
      <span>~/notes $ ls</span>
      <span>Daily.md&nbsp;&nbsp;Ideas.md&nbsp;&nbsp;Inbox.md</span>
      <span>&nbsp;</span>
      <span>You quit, and the notes are still here.</span>
      <span>That is the whole idea.</span>
      <span>&nbsp;</span>
      <span>
        ~/notes $ marky .<i />
      </span>
      <span className="opacity-60">Press any key.</span>
    </button>,
    document.body
  );
}

/** Everything hidden on the page, and the status line it speaks through. */
export default function Secrets() {
  const [command, setCommand] = useState(false);
  const [quit, setQuit] = useState(false);
  const [paper, setPaper] = useState(false);
  const note = message.use();
  const found = secrets.use();
  const buffer = useRef("");
  const back = useCallback(() => setQuit(false), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (event.key === ":") {
        event.preventDefault();
        setCommand(true);
        return;
      }
      if (event.key.length !== 1) return;
      buffer.current = (buffer.current + event.key.toLowerCase()).slice(-9);
      if (buffer.current === "[[marky]]") {
        buffer.current = "";
        rain();
        if (!findSecret("link")) say("[[Marky]] links here. One backlink added.");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    window.marky = () => {
      findSecret("console");
      return "It is a folder of text files. There is not much more to see, which is the point.";
    };
    console.log(
      "%c[[Marky]]%c\nMarkdown notes in a folder you own.\nYou opened the console, so you may as well call marky()",
      "font: 600 28px system-ui; color: #6d5ce0",
      "font: 13px system-ui"
    );
    return () => {
      delete window.marky;
    };
  }, []);

  // On paper the page is its own Markdown.
  useEffect(() => {
    const before = () => {
      flushSync(() => setPaper(true));
      findSecret("print");
    };
    const after = () => setPaper(false);
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, []);

  const complete = found.size === SECRETS.length;
  const wasComplete = useRef(complete);
  useEffect(() => {
    if (complete && !wasComplete.current) rain(120);
    wasComplete.current = complete;
  }, [complete]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => message.set(null), 5200);
    return () => window.clearTimeout(timer);
  }, [note]);

  return (
    <>
      <div className="status-line" role="status" aria-live="polite">
        {note && !command && (
          <span key={note.key} className="frost swap-in" dir="auto">
            {note.text}
          </span>
        )}
      </div>
      {command && <CommandLine onClose={() => setCommand(false)} onQuit={() => setQuit(true)} />}
      {quit && <Shell onBack={back} />}
      {paper && createPortal(<pre className="paper">{siteMarkdown()}</pre>, document.body)}
    </>
  );
}
