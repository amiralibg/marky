import { Check, Copy } from "lucide-react";
import { useMemo, useState } from "react";
import { siteMarkdown } from "../lib/siteMarkdown";
import { setPageView } from "../lib/view";

const INLINE =
  /(\[\[[^\]]+\]\])|(\*\*[^*]+\*\*)|(`[^`]+`)|(\[[^\]]+\]\([^)]+\))|(\*[^*\s][^*]*\*)/g;

/** Just enough highlighting for the Markdown this page is written in. */
function Line({ text, fenced, meta }: { text: string; fenced: boolean; meta: boolean }) {
  if (fenced) return <span className="s-code">{text}</span>;
  if (meta) {
    const [, key, value] = /^([^:]+:)(.*)$/.exec(text) ?? [];
    return key ? (
      <>
        <span className="s-key">{key}</span>
        <span className="s-str">{value}</span>
      </>
    ) : (
      <span className="s-mark">{text}</span>
    );
  }
  const heading = /^(#{1,6} )(.*)$/.exec(text);
  const lead = heading ? null : /^(\s*(?:- \[[ x]\] |- |> )(?:\[![a-z]+\] )?)(.*)$/.exec(text);
  const body = heading?.[2] ?? lead?.[2] ?? text;
  const parts = body.split(INLINE).filter((part) => part !== undefined && part !== "");
  const content = parts.map((part, i) =>
    /^\[/.test(part) ? (
      <span key={i} className="s-link">
        {part}
      </span>
    ) : /^\*\*/.test(part) ? (
      <b key={i}>{part}</b>
    ) : /^\*/.test(part) ? (
      <em key={i}>{part}</em>
    ) : /^`/.test(part) ? (
      <span key={i} className="s-str">
        {part}
      </span>
    ) : (
      part
    )
  );
  return (
    <>
      {(heading?.[1] || lead?.[1]) && <span className="s-mark">{heading?.[1] ?? lead?.[1]}</span>}
      {heading ? <b>{content}</b> : content}
    </>
  );
}

export function SourceText({ source }: { source: string }) {
  let fenced = false;
  let meta = false;
  return (
    <ol className="source-lines">
      {source.split("\n").map((text, i) => {
        const fence = text.startsWith("```");
        if (i === 0) meta = true;
        const isMeta = meta;
        if (i > 0 && text === "---" && meta) meta = false;
        const inFence = fenced || fence;
        if (fence) fenced = !fenced;
        return (
          <li key={i}>
            <bdi dir="auto">{text ? <Line text={text} fenced={inFence} meta={isMeta} /> : "​"}</bdi>
          </li>
        );
      })}
    </ol>
  );
}

export default function SourcePage({ version }: { version?: string }) {
  const source = useMemo(() => siteMarkdown(version), [version]);
  const [copied, setCopied] = useState(false);
  return (
    <main className="section-x py-10 md:py-16">
      <h1 className="sr-only">Marky, as Markdown</h1>
      <div className="flex items-center justify-between gap-4 pb-5">
        <p className="font-mono text-[13px] text-ink-soft">marky.md</p>
        <button
          type="button"
          className="chip"
          onClick={() => {
            void navigator.clipboard.writeText(source).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            });
          }}
        >
          {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
          <span aria-live="polite">{copied ? "Copied" : "Copy the note"}</span>
        </button>
      </div>
      <div className="paper-surface overflow-hidden !rounded-lg py-6">
        <SourceText source={source} />
      </div>
      <button
        type="button"
        className="marky-link mt-6 text-[15px]"
        onClick={() => setPageView("read")}
      >
        Back to the page
      </button>
    </main>
  );
}
