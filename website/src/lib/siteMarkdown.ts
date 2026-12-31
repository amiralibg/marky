import { FAQ } from "../components/faqData";
import { FEATURES } from "../components/featureData";
import { GITHUB_REPO_URL } from "./releases";

/** The home page, written the way you would write it in Marky. */
export function siteMarkdown(version = "latest") {
  return `---
title: Marky
version: ${version}
price: 0
license: MIT
platforms: [macOS, Windows, Linux]
---

# Notes that [[link]]

Point Marky at a folder and start writing. Your notes stay **plain Markdown**
on your own disk, wiki links work between them, and there is no account to make.

[Download Marky](#download)

> [!tip] You are reading the source
> This is the same page, as the note it could have been.
> Press *Read* at the bottom of the window to go back.

## Built on files you already own

${FEATURES.map((feature) => `- **${feature.title}** ${feature.body}`).join("\n")}

## Two alphabets, one line

- React یک کتابخانه جاوااسکریپت است.
- Next.js چیست؟
- سلام is the Persian word for hello.

## Questions

${FAQ.map(({ q, a }) => `### ${q}\n\n${a}`).join("\n\n")}

## Download

| System  | Processor             | Format              |
| ------- | --------------------- | ------------------- |
| macOS   | Apple Silicon, Intel  | dmg, Homebrew       |
| Windows | x64, ARM64            | exe, msi            |
| Linux   | x64, ARM64            | AppImage, deb, rpm  |

\`\`\`sh
brew install --cask amiralibg/marky/marky
\`\`\`

---

- [x] Read the source
- [ ] Find the other [secrets](secrets.md)
- [ ] Look at the [real source](${GITHUB_REPO_URL})
`;
}
