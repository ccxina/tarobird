/** The first Windows catalog read may need to mirror the installed profile before it can launch DSH. */
export const DEEPSEEK_CATALOG_PREPARATION_MS = 60_000;
export const DEEPSEEK_CATALOG_QUERY_MS = 30_000;
export const DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS = DEEPSEEK_CATALOG_PREPARATION_MS + DEEPSEEK_CATALOG_QUERY_MS + 10_000;
