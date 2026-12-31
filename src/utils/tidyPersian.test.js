import { describe, expect, it } from "vitest";
import { tidyPersian } from "./tidyPersian";

const Z = "‌";

describe("tidyPersian", () => {
  it("uses Persian letters and half-spaces", () => {
    expect(tidyPersian("كتاب هاي علي را مي خواهم")).toBe(`کتاب${Z}های علی را می${Z}خواهم`);
    expect(tidyPersian("او نمی داند")).toBe(`او نمی${Z}داند`);
    expect(tidyPersian(`می${Z}${Z}روم و کتاب${Z} خوب`)).toBe(`می${Z}روم و کتاب خوب`);
  });

  it("uses Persian punctuation after Persian words only", () => {
    expect(tidyPersian("سلام, خوبی?")).toBe("سلام، خوبی؟");
    expect(tidyPersian("اول ،دوم")).toBe("اول، دوم");
    expect(tidyPersian("React, Vue and more?")).toBe("React, Vue and more?");
    expect(tidyPersian("قیمت 1,200 تومان")).toBe("قیمت 1,200 تومان");
  });

  it("leaves words that only look like endings", () => {
    expect(tidyPersian("هوا تر است")).toBe("هوا تر است");
    expect(tidyPersian("قدیمی خانه")).toBe("قدیمی خانه");
    expect(tidyPersian("این هاله است")).toBe("این هاله است");
  });

  it("never touches code, links, maths, tags or front matter", () => {
    const kept = [
      "---",
      "title: كتاب, دوم",
      "---",
      "`كد, اول?` [[كتاب ها]] $ك, ي$ https://x.ir/كتاب?ي",
      "",
      "```",
      "print('سلام, كتاب ها')",
      "```",
      "",
      '<a title="كتاب ها">',
    ].join("\n");
    expect(tidyPersian(kept)).toBe(kept);
    expect(tidyPersian("[كتاب](كتاب.md)")).toBe("[کتاب](كتاب.md)");
  });

  it("changes nothing the second time", () => {
    const once = tidyPersian("كتاب هاي من , مي آيند ... خوب ?");
    expect(tidyPersian(once)).toBe(once);
  });
});
