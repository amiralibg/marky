import { describe, it, expect } from "vitest";
import {
  detectBaseDirection,
  detectExplicitDirection,
  detectExplicitMarkdownLineDirection,
  detectMarkdownLineDirection,
  stripMarkdownLinePrefix,
  normalizePersianText,
  resolvePropertiesDirection,
  isRTLLine,
  findIsolateRuns,
  detectDocumentDirection,
  resolveGroupDirection,
  resolveTextDirection,
} from "./bidi";

const runsOf = (text, base) => findIsolateRuns(text, base).map((r) => text.slice(r.start, r.end));

describe("detectBaseDirection", () => {
  it("uses the first strong character", () => {
    expect(detectBaseDirection("Hello سلام")).toBe("ltr");
    expect(detectBaseDirection("سلام Hello")).toBe("rtl");
  });

  it("skips leading neutrals", () => {
    expect(detectBaseDirection("«سلام» hello")).toBe("rtl");
    expect(detectBaseDirection("  — (Hello) سلام")).toBe("ltr");
  });

  it("defaults to ltr with no strong characters", () => {
    expect(detectBaseDirection("123 — !?")).toBe("ltr");
    expect(detectBaseDirection("")).toBe("ltr");
    expect(isRTLLine("123")).toBe(false);
  });

  it("does not treat Persian digits or punctuation as strong RTL characters", () => {
    expect(detectBaseDirection("۱۲۳ hello")).toBe("ltr");
    expect(detectBaseDirection("؟ hello")).toBe("ltr");
    expect(detectBaseDirection("۱۲۳ سلام")).toBe("rtl");
  });

  it("falls back to RTL for Persian-only digits/punctuation when no strong chars exist", () => {
    expect(detectBaseDirection("۱۴۰۴/۰۹/۲۴")).toBe("rtl");
    expect(detectExplicitDirection("۱۴۰۴/۰۹/۲۴")).toBe("rtl");
    expect(detectExplicitDirection("")).toBe(null);
    expect(detectExplicitDirection("123 — !?")).toBe(null);
  });
});

describe("detectMarkdownLineDirection & stripMarkdownLinePrefix", () => {
  it("keeps checked Persian tasks RTL instead of flipping on [x]", () => {
    expect(stripMarkdownLinePrefix("- [x] کار اول")).toBe("کار اول");
    expect(detectMarkdownLineDirection("- [x] کار اول")).toBe("rtl");
    expect(detectMarkdownLineDirection("- [X] کار دوم")).toBe("rtl");
    expect(detectMarkdownLineDirection("- [-] کار لغو شده")).toBe("rtl");
    expect(isRTLLine("- [x] کار اول")).toBe(true);
  });

  it("returns null for neutral prefix-only lines so the editor can inherit direction", () => {
    expect(detectExplicitMarkdownLineDirection("")).toBe(null);
    expect(detectExplicitMarkdownLineDirection(">")).toBe(null);
    expect(detectExplicitMarkdownLineDirection("- ")).toBe(null);
    expect(detectExplicitMarkdownLineDirection("- [ ] ")).toBe(null);
    expect(detectExplicitMarkdownLineDirection("## ")).toBe(null);
    expect(detectExplicitMarkdownLineDirection("۱. ")).toBe("rtl");
  });

  it("keeps Persian callouts and footnote definitions RTL", () => {
    expect(detectMarkdownLineDirection("> [!NOTE] نکته مهم")).toBe("rtl");
    expect(detectMarkdownLineDirection("> [!tip]+ راهنما")).toBe("rtl");
    expect(detectMarkdownLineDirection("[^note]: توضیح فارسی")).toBe("rtl");
    expect(detectMarkdownLineDirection("۱. آیتم اول")).toBe("rtl");
    expect(detectMarkdownLineDirection("> - [x] کار داخل نقل‌قول")).toBe("rtl");
  });

  it("keeps English tasks and callouts LTR", () => {
    expect(detectMarkdownLineDirection("- [x] Buy milk")).toBe("ltr");
    expect(detectMarkdownLineDirection("> [!NOTE] Important detail")).toBe("ltr");
  });
});

describe("normalizePersianText", () => {
  it("normalizes Arabic variants, diacritics, and Persian digits", () => {
    expect(normalizePersianText("يادداشت كاري ۱۲۳")).toBe("یادداشت کاری 123");
    expect(normalizePersianText("مَدْرَسَة")).toBe("مدرسه");
    expect(normalizePersianText("می‌خواهم", { foldZwnj: true })).toBe("می خواهم");
  });
});

describe("resolvePropertiesDirection", () => {
  it("parses dir, direction, and rtl properties", () => {
    expect(resolvePropertiesDirection({ dir: "rtl" })).toBe("rtl");
    expect(resolvePropertiesDirection({ direction: "LTR" })).toBe("ltr");
    expect(resolvePropertiesDirection({ rtl: "true" })).toBe("rtl");
    expect(resolvePropertiesDirection({ rtl: "false" })).toBe("ltr");
    expect(resolvePropertiesDirection({})).toBe(null);
  });
});

describe("findIsolateRuns", () => {
  it("finds RTL runs inside an LTR line", () => {
    expect(runsOf("hero sub-line reads «برای هر کسی» with", "ltr")).toEqual(["برای هر کسی"]);
  });

  it("finds LTR runs inside an RTL line", () => {
    expect(runsOf("سلام dashboard settings است", "rtl")).toEqual(["dashboard settings"]);
  });

  it("trims neutral characters from the edges of a run", () => {
    // The guillemets and the trailing period stay outside so they resolve
    // against the base direction instead of flipping to the other side.
    expect(runsOf("reads «برای هر کسی».", "ltr")).toEqual(["برای هر کسی"]);
  });

  it("keeps interior spaces and commas inside a run", () => {
    expect(runsOf("mix (مشاور، مدرس خصوصی، خیاط) here", "ltr")).toEqual([
      "مشاور، مدرس خصوصی، خیاط",
    ]);
  });

  it("splits a breadcrumb on arrows in an LTR line", () => {
    expect(runsOf("Settings (/dashboard/settings → خدمات → ویرایش):", "ltr")).toEqual([
      "خدمات",
      "ویرایش",
    ]);
  });

  it("does not split a Latin phrase on arrows in an RTL line", () => {
    expect(runsOf("مسیر Settings → Services را باز کن", "rtl")).toEqual(["Settings → Services"]);
  });

  it("splits a spaced slash list in an LTR line", () => {
    expect(runsOf("roles are now سالن زیبایی / مشاور خانواده / مدرس زبان and", "ltr")).toEqual([
      "سالن زیبایی",
      "مشاور خانواده",
      "مدرس زبان",
    ]);
  });

  it("keeps an unspaced slash compound as one run", () => {
    expect(runsOf("includes the new مشاوره/کلاس/عکاسی terms.", "ltr")).toEqual([
      "مشاوره/کلاس/عکاسی",
    ]);
  });

  it("attaches digits that follow a strong character", () => {
    expect(runsOf("price قیمت 300 tomans", "ltr")).toEqual(["قیمت 300"]);
    // A leading number stays out of the run, which is what puts it on the
    // correct side once the run is isolated.
    expect(runsOf("price 300 قیمت here", "ltr")).toEqual(["قیمت"]);
  });

  it("separates runs split by strong characters of the base direction", () => {
    expect(runsOf("a سلام b خداحافظ c", "ltr")).toEqual(["سلام", "خداحافظ"]);
  });

  it("keeps technical prefixes and suffixes inside LTR isolates in RTL lines", () => {
    expect(runsOf("مسیر /api/v1 را باز کن", "rtl")).toEqual(["/api/v1"]);
    expect(runsOf("تابع foo() کار می‌کند", "rtl")).toEqual(["foo()"]);
    expect(runsOf("فلگ --verbose فعال است", "rtl")).toEqual(["--verbose"]);
    expect(runsOf("متغیر $HOME و C++ است", "rtl")).toEqual(["$HOME", "C++"]);
    expect(runsOf("پوشه .obsidian و فایل ./config.json است", "rtl")).toEqual([
      ".obsidian",
      "./config.json",
    ]);
  });

  it("keeps balanced brackets, generics, calls, quotes, and English links intact in RTL lines", () => {
    expect(
      runsOf(
        'تابع console.log(x) و متد array[0] و نوع Map<string, number> و رشته "hello world" است.',
        "rtl"
      )
    ).toEqual(["console.log(x)", "array[0]", "Map<string, number>", "hello world"]);
    expect(runsOf("عبارت React (v19) یا fn(a, b) یا useState<boolean>(false) است.", "rtl")).toEqual(
      ["React (v19)", "fn(a, b)", "useState<boolean>(false)"]
    );
    expect(runsOf('فراخوانی foo("bar") و foo(bar()) و don\'t stop در متن', "rtl")).toEqual([
      'foo("bar")',
      "foo(bar())",
      "don't stop",
    ]);
    // Outer RTL parentheses around an English token must stay outside the isolate.
    expect(runsOf("تغییرات مهم (برای مثال API) دارد.", "rtl")).toEqual(["API"]);
    // Full English markdown links stay as one clean LTR isolate; Persian-labeled links isolate only the URL.
    expect(
      runsOf(
        "این [لینک گوگل](https://google.com/search?q=test) و این [React Docs](https://react.dev/learn) است.",
        "rtl"
      )
    ).toEqual(["https://google.com/search?q=test", "[React Docs](https://react.dev/learn)"]);
  });

  it("returns nothing for single-direction text", () => {
    expect(findIsolateRuns("plain english only", "ltr")).toEqual([]);
    expect(findIsolateRuns("فقط فارسی", "rtl")).toEqual([]);
    expect(findIsolateRuns("", "ltr")).toEqual([]);
  });
});

describe("resolveTextDirection", () => {
  it("reads a Persian sentence as Persian when it opens with a Latin name", () => {
    expect(resolveTextDirection("React یک کتابخانه جاوااسکریپت است.")).toBe("rtl");
    expect(resolveTextDirection("Next.js چیست؟")).toBe("rtl");
    expect(resolveTextDirection("**Docker** را نصب کنید")).toBe("rtl");
    expect(resolveTextDirection("`npm run build` را اجرا کنید")).toBe("rtl");
    expect(resolveTextDirection("https://example.com/a/b را باز کنید")).toBe("rtl");
  });

  it("reads an English sentence as English when it opens with a Persian word", () => {
    expect(resolveTextDirection("سلام is the Persian word for hello, used every day")).toBe("ltr");
  });

  it("lets the surroundings settle a mixed fragment", () => {
    expect(resolveTextDirection("React و Vue", "rtl")).toBe("rtl");
    expect(resolveTextDirection("Learn فارسی", "ltr")).toBe("ltr");
  });

  it("obeys an explicit mark at the start", () => {
    expect(resolveTextDirection("\u200FHello there")).toBe("rtl");
    expect(resolveTextDirection("\u200Eسلام دنیا")).toBe("ltr");
  });

  it("has no opinion about numbers and symbols", () => {
    expect(resolveTextDirection("2.0 — 100%")).toBe(null);
  });
});

describe("resolveGroupDirection and detectDocumentDirection", () => {
  it("treats a list of Latin names with Persian items as Persian", () => {
    expect(resolveGroupDirection("React\nVue\nزیرمورد فارسی")).toBe("rtl");
    expect(resolveGroupDirection("one two three four five six سلام")).toBe("ltr");
  });

  it("judges a note by its prose, not its code", () => {
    const note =
      "---\ntitle: Setup guide\n---\n\nراهنمای نصب برنامه\n\n```sh\nnpm install --save something very long\n```\n";
    expect(detectDocumentDirection(note)).toBe("rtl");
    expect(detectDocumentDirection("# Hello\n\nplain text")).toBe("ltr");
    expect(detectDocumentDirection("123")).toBe(null);
  });
});

describe("findIsolateRuns with Persian commas", () => {
  it("keeps a Persian list of Latin names in reading order", () => {
    expect(runsOf("از React، Vue، Svelte استفاده کن", "rtl")).toEqual(["React", "Vue", "Svelte"]);
  });
});
