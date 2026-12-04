import english from "./en.json" with { type: "json" };
import japanese from "./ja.json" with { type: "json" };

export const UI_CATALOGS: Record<string, Record<string, string>> = { en: english, ja: japanese };
