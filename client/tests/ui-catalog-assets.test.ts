import { expect, it } from "vitest";
import { UI_CATALOGS } from "../src/locales/ui-catalogs.js";
import { packedUiCatalogModule } from "../ui-catalog-assets.js";

async function load(english: Record<string, string>, japanese: Record<string, string>) {
  const module = packedUiCatalogModule(english, japanese);
  const url = "data:text/javascript;base64," + Buffer.from(module).toString("base64");
  return (await import(/* @vite-ignore */ url)).UI_CATALOGS as typeof UI_CATALOGS;
}

it("preserves every translation from both production dictionaries", async () => {
  const { en, ja } = UI_CATALOGS;
  const packed = await load(en, ja);
  expect({ ...packed.en }).toEqual(en);
  expect({ ...packed.ja }).toEqual(ja);
});

it("preserves empty translations, missing keys, and independent values", async () => {
  const packed = await load({ shared: "English", onlyEnglish: "" }, { shared: "Japanese", onlyJapanese: "unique" });
  expect({ ...packed.en }).toEqual({ shared: "English", onlyEnglish: "" });
  expect({ ...packed.ja }).toEqual({ shared: "Japanese", onlyJapanese: "unique" });
});
