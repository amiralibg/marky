export type FeatureId =
  | "local"
  | "wiki"
  | "editor"
  | "home"
  | "html"
  | "typeface"
  | "search"
  | "math"
  | "themes"
  | "templates"
  | "quiet"
  | "translucent"
  | "graph";

export type Feature = {
  id: FeatureId;
  title: string;
  body: string;
};

export const FEATURES: Feature[] = [
  {
    id: "local",
    title: "Open a folder, get a vault.",
    body: "Any directory on your machine will do. What lands in it are ordinary .md files, so you can keep them in git, in Dropbox, or on a USB stick and Marky will not mind either way.",
  },
  {
    id: "wiki",
    title: "Link notes with [[brackets]].",
    body: "Type two brackets and pick from autocomplete. Every note lists what points back at it, with a line of surrounding text, and resting the pointer on a link shows the note behind it.",
  },
  {
    id: "editor",
    title: "Long notes open at once.",
    body: "Source, Live and Read are three views of one note, and switching keeps your line. A note the length of a short book opens for reading in about an eighth of a second, seven times faster than the last version.",
  },
  {
    id: "home",
    title: "A Home for the vault.",
    body: "Your vault opens on a library of folders and notes, each drawn as a small preview of what is inside. Recent and pinned notes sit beside it, with upcoming and recurring notes below.",
  },
  {
    id: "html",
    title: "HTML beside your Markdown.",
    body: "An .html file in the vault opens in a tab like any note. Read it as it renders, edit its text in place, or edit the source. It runs sandboxed and can only load the files next to it.",
  },
  {
    id: "typeface",
    title: "Sans, serif or mixed.",
    body: "Hanken Grotesk, Newsreader, or sans body with serif headings. One setting covers Live and Read together, and Source always stays monospaced.",
  },
  {
    id: "quiet",
    title: "One bar, and then your note.",
    body: "Tabs, the view switch and the menu share the title bar. There are no scrollbars anywhere, and word count and reading time sit in a quiet status line.",
  },
  {
    id: "translucent",
    title: "Let the desktop show through.",
    body: "Turn on the translucent window and your wallpaper shows softly blurred behind the sidebar and title bar, on macOS and Windows. Notes always stay on an opaque page.",
  },
  {
    id: "search",
    title: "Fuzzy search that forgives you.",
    body: "Search runs over note names and note contents at once, so a half-remembered phrase is enough. Everything else in the app has a command palette entry.",
  },
  {
    id: "math",
    title: "Mermaid, KaTeX, footnotes.",
    body: "Diagrams and maths render, code is highlighted, callouts and footnotes just work. There is no plugin to go and install first.",
  },
  {
    id: "themes",
    title: "Sixteen themes, nine accents.",
    body: "Vault, Paper, Black, Nord, Gruvbox, Catppuccin, Rosé Pine and more, each of them pairable with an accent colour. Keyboard shortcuts are yours to remap as well.",
  },
  {
    id: "templates",
    title: "Daily notes on a schedule.",
    body: "Write a template once and Marky opens the next note already filled in, daily, weekly or monthly. Today’s page is always one shortcut away.",
  },
];
