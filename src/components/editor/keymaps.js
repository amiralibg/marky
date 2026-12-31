import { indentLess } from "@codemirror/commands";
import { closeSearchPanel, openSearchPanel, searchPanelOpen } from "@codemirror/search";
import { flipDirection, indentListOrTab, toggleFormat } from "./editorCommands";

const FORMAT_ACTIONS = {
  bold: { before: "**", after: "**", placeholder: "bold text" },
  italic: { before: "*", after: "*", placeholder: "italic text" },
  link: { before: "[", after: "](https://)", placeholder: "link text" },
  codeBlock: { before: "```\n", after: "\n```", placeholder: "code" },
  list: { before: "- ", after: "", placeholder: "item" },
};

const toCodeMirrorKey = (keymap) => {
  if (!keymap?.key) return null;

  const prefixes = [];
  if (keymap.modifiers?.includes("mod")) prefixes.push("Mod");
  if (keymap.modifiers?.includes("shift")) prefixes.push("Shift");
  if (keymap.modifiers?.includes("alt")) prefixes.push("Alt");

  const key = keymap.key.length === 1 ? keymap.key.toLowerCase() : keymap.key;
  prefixes.push(key);
  return prefixes.join("-");
};

const toggleSearchPanel = (view) =>
  searchPanelOpen(view.state) ? closeSearchPanel(view) : openSearchPanel(view);

export const buildMarkyKeymaps = (editorSearchKeymap, formattingKeymaps = {}) => {
  const keymaps = [
    {
      key: "Tab",
      run: indentListOrTab,
    },
    {
      key: "Shift-Tab",
      run: indentLess,
    },
  ];

  const searchKey = toCodeMirrorKey(editorSearchKeymap);
  if (searchKey) {
    keymaps.push({
      key: searchKey,
      run: toggleSearchPanel,
      scope: "editor search-panel",
      preventDefault: true,
    });
  }

  Object.entries(FORMAT_ACTIONS).forEach(([actionId, format]) => {
    const key = toCodeMirrorKey(formattingKeymaps[actionId]);
    if (!key) return;

    keymaps.push({
      key,
      run: (view) => toggleFormat(view, format),
      preventDefault: true,
    });
  });

  const directionKey = toCodeMirrorKey(formattingKeymaps.flipDirection);
  if (directionKey) {
    keymaps.push({ key: directionKey, run: flipDirection, preventDefault: true });
  }

  return keymaps;
};
