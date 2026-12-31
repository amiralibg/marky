import { createStore } from "./store";

/** The app's nine accent colours (src/store/settingsStore.js). */
export const ACCENTS = [
  { id: "purple", name: "Purple", value: "#6d5ce0" },
  { id: "blue", name: "Blue", value: "#3b6fd0" },
  { id: "pink", name: "Pink", value: "#d65b9a" },
  { id: "red", name: "Red", value: "#d35450" },
  { id: "orange", name: "Orange", value: "#d57a32" },
  { id: "green", name: "Green", value: "#4f9d69" },
  { id: "lavender", name: "Lavender", value: "#a874ff" },
  { id: "teal", name: "Teal", value: "#3fb0b8" },
  { id: "yellow", name: "Yellow", value: "#d3a44a" },
] as const;

export type AccentId = (typeof ACCENTS)[number]["id"];

export const accent = createStore<AccentId>("purple");

/** Recolour the whole page. The stylesheet derives every shade from this one. */
export function setAccent(id: AccentId) {
  const root = document.documentElement;
  accent.set(id);
  if (id === "purple") {
    delete root.dataset.accent;
    root.style.removeProperty("--picked");
    return;
  }
  root.dataset.accent = id;
  root.style.setProperty("--picked", ACCENTS.find((item) => item.id === id)!.value);
}
