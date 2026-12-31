import { parseFrontmatter } from "./frontmatter";

const FENCE = /^\s*(?:>\s*)*(`{3,}|~{3,})/;
const TASK = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\] )/;

/**
 * Tick or untick the task on source line `line` (from 1). Returns the text
 * unchanged when there is no such task there, which means the page is out of
 * date and guessing would tick something else.
 */
export function toggleTaskAt(markdown, line, checked) {
  const lines = markdown.split("\n");
  const task = TASK.exec(lines[line - 1] ?? "");
  if (!task) return markdown;
  lines[line - 1] = task[1] + (checked ? "x" : " ") + lines[line - 1].slice(task[1].length + 1);
  return lines.join("\n");
}

// Private-use characters, which no keyboard types.
const OPEN = "\uE000";
const CLOSE = "\uE001";

/**
 * Write each task's line number into its text, for the renderer to carry
 * through to the checkbox. The parser alone knows which of these lines are
 * tasks and which are only text in a comment or an indented block; a number
 * that ends up anywhere but behind a checkbox is dropped again.
 */
export function markTaskLines(markdown) {
  if (!markdown.includes("[")) return markdown;
  const { hasFrontmatter, body } = parseFrontmatter(markdown);
  const skipped =
    hasFrontmatter && markdown.endsWith(body)
      ? markdown.slice(0, markdown.length - body.length).split("\n").length - 1
      : 0;
  let fence = null;
  return markdown
    .split("\n")
    .map((text, i) => {
      if (i < skipped) return text;
      const mark = FENCE.exec(text)?.[1];
      if (mark) {
        if (!fence) fence = mark;
        else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
        return text;
      }
      if (fence) return text;
      return text.replace(TASK, (head) => `${head}${OPEN}${i + 1}${CLOSE} `);
    })
    .join("\n");
}

const BOX = new RegExp(`<input([^>]*type="checkbox"[^>]*)>\\s*${OPEN}(\\d+)${CLOSE} ?`, "g");
const LEFTOVER = new RegExp(`${OPEN}\\d+${CLOSE} ?`, "g");

/** Move the numbers from the text onto the checkboxes, in rendered HTML. */
export const placeTaskLines = (html) =>
  html.includes(OPEN)
    ? html.replace(BOX, '<input$1 data-task-line="$2"> ').replace(LEFTOVER, "")
    : html;
