import { parseFrontmatter } from "./frontmatter";

const FENCE = /^\s*(?:>\s*)*(`{3,}|~{3,})/;
const TASK = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\](?:\s|$))/;

/**
 * Tick or untick the `index`-th task of a note, counting the ones Read mode
 * draws a box for: any list marker, quoted or not, and never a `- [ ]` that is
 * only an example inside a code block.
 */
export function toggleTask(markdown, index) {
  const { hasFrontmatter, body } = parseFrontmatter(markdown);
  const start = hasFrontmatter && markdown.endsWith(body) ? markdown.length - body.length : 0;
  const lines = markdown.slice(start).split("\n");
  let fence = null;
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    const mark = FENCE.exec(lines[i])?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const task = TASK.exec(lines[i]);
    if (!task) continue;
    if (seen === index) {
      const state = task[2] === " " ? "x" : " ";
      lines[i] = task[1] + state + lines[i].slice(task[1].length + 1);
      return markdown.slice(0, start) + lines.join("\n");
    }
    seen += 1;
  }
  return markdown;
}
