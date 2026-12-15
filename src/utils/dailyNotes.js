const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const LONG_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * Format a daily note filename using Obsidian/Moment-style tokens
 * (`YYYY`, `YY`, `MMMM`, `MMM`, `MM`, `M`, `DD`, `D`, `dddd`, `ddd`).
 */
export const formatDailyNoteTitle = (date = new Date(), format = "YYYY-MM-DD") => {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const dow = date.getDay();
  const tokens = {
    YYYY: String(year),
    YY: String(year).slice(-2),
    MMMM: LONG_MONTHS[month - 1],
    MMM: SHORT_MONTHS[month - 1],
    MM: String(month).padStart(2, "0"),
    M: String(month),
    DD: String(day).padStart(2, "0"),
    D: String(day),
    dddd: LONG_DAYS[dow],
    ddd: SHORT_DAYS[dow],
  };
  const pattern = (format || "YYYY-MM-DD").trim();
  // Take only the last path segment if Obsidian format contains subfolders like YYYY/MM/YYYY-MM-DD
  const leaf = pattern.split("/").pop() || "YYYY-MM-DD";
  return leaf.replace(/YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd/g, (tok) => tokens[tok] ?? tok);
};

export const buildDailyNoteContent = (date = new Date()) => {
  const longDate = date.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  return `# ${longDate}

## Morning Reflection
**Mood:** 
**Goals for today:**
- 
- 
- 

## Notes


## Evening Reflection
**What went well:**
- 

**What could be improved:**
- 

**Grateful for:**
- 

---
#journal
`;
};
