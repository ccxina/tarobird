/** Cosmetic hints only. Never scan ordinary prose, resolve a path, or make
 * a local file clickable. Ambiguous expressions stay ordinary inline code. */
export function isMarkdownFileLabel(value: string): boolean {
  return value.length <= 512 && !value.startsWith("//") &&
    /^(?:[a-z]:[\\/])?[\p{L}\p{M}\p{N}_.%~@+\\/-]+\.(?:[cm]?[jt]sx?|jsonc?|mdx?|txt|csv|pdf|docx?|xlsx?|pptx?|html?|css|scss|vue|svelte|xml|ya?ml|toml|py|go|rs|java|kt|swift|cpp|c|h|cs|sh|sql|log|svg|png|jpe?g|gif|webp|mov|mp[34]|wav|zip)(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?$/iu.test(value);
}
