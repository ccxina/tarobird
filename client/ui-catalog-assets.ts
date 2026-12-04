import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizePath, type Plugin } from "vite";

type Catalog = Record<string, string>;

export function packedUiCatalogModule(english: Catalog, japanese: Catalog): string {
  const keys = new Set([...Object.keys(english), ...Object.keys(japanese)]);
  const rows = [...keys].map(key => [key,
    Object.hasOwn(english, key) ? english[key] : null,
    Object.hasOwn(japanese, key) ? japanese[key] : null,
  ]);
  // Keep both dictionaries synchronous and available offline, but ship each
  // common source-language key once. Null denotes a missing translation.
  return `export const UI_CATALOGS = (() => {
    const en = Object.create(null);
    const ja = Object.create(null);
    for (const [key, english, japanese] of ${JSON.stringify(rows)}) {
      if (english !== null) en[key] = english;
      if (japanese !== null) ja[key] = japanese;
    }
    return { en, ja };
  })();`;
}

export function uiCatalogAssets(): Plugin {
  const module = normalizePath(fileURLToPath(new URL("./src/locales/ui-catalogs.ts", import.meta.url)));
  const parse = (name: "en" | "ja"): Catalog => JSON.parse(readFileSync(new URL(`./src/locales/${name}.json`, import.meta.url), "utf8"));
  return {
    name: "tarobird-pack-ui-catalogs",
    enforce: "pre",
    apply: "build",
    load(id) {
      if (id === module) return packedUiCatalogModule(parse("en"), parse("ja"));
    },
  };
}
