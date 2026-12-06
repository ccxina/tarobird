/** Resolve visible member names and IDs without interpreting code or emails as
 * recipients. Ambiguous/unknown mentions stay explicit so parallel mode cannot
 * silently turn a directed request into a broadcast. */
export function groupMentions(text: string, members: { id: string; names: string[] }[], bindings: readonly { label: string; id: string }[] = []): { ids: string[]; unresolved: string[]; ambiguous?: string[]; scopedLocalIds?: string[]; stale?: string[] } {
  // A pasted/open fence remains code through EOF. A shorter fence inside a
  // longer one is content, and a closing fence cannot carry an info string.
  // Keep this scan linear: recipient discovery runs while the user types.
  let fence: { character: string; length: number } | undefined;
  const prose = text.split(/\r?\n/).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence.character && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      return "";
    }
    if (marker && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) {
      fence = { character: marker[1]![0]!, length: marker[1]!.length }; return "";
    }
    return line;
  }).join('\n').replace(/(`+)[\s\S]*?\1/g, " ");
  const aliases = new Map<string, Set<string>>();
  for (const member of members) for (const name of [member.id, ...member.names]) {
    const key = name.trim().toLowerCase();
    if (key) aliases.set(key, new Set([...(aliases.get(key) ?? []), member.id]));
  }
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length), lower = prose.toLowerCase();
  const memberIds = new Set(members.map(member => member.id));
  const ids = new Set<string>(), unresolved = new Set<string>(), ambiguous = new Set<string>(), scopedLocalIds = new Set<string>(), stale = new Set<string>();
  // Chinese and Japanese prose put no space around a mention ("请@GG1看一下").
  // A mention therefore also starts right after CJK text, but never after a
  // Latin letter, digit, "/" or "." (emails, URLs, package scopes). A name
  // ending in an ASCII letter/digit also ends right before CJK text; a
  // CJK-final name still needs punctuation or space, because "@助手乙" may be
  // a different, unknown Bot rather than "@助手" + "乙".
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const strict = (value: string | undefined) => value === undefined || /[\s,，。.!！?？:：;；、)）\]】」』》”’]/u.test(value);
  const boundary = (name: string, value: string | undefined) => strict(value) || /[a-z0-9]$/.test(name) && cjk.test(value!);
  const pattern = /(^|[\s,，。!！?？:：;；、(（\[【「『《“‘]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[@＠]/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(prose))) {
    const start = match.index + match[0].length;
    const suffix = prose.slice(start);
    // The draft records which member each label was picked for, whatever the
    // label's shape: one word, punctuation, words joined by no-break spaces.
    // That member stays the recipient while it is in the group, whatever its
    // label shows now; once it has left, the label is stale even if another
    // member (say a same-named Bot that took its place) now has that label.
    // Nor does a member that joins later with a longer name take it over:
    // "@Reviewer 2 个版本" stays with the Reviewer that was picked even once a
    // "Reviewer 2" is in the group. Picking another member records that one
    // (the longest recorded label here wins); deleting the mention drops the
    // record, so a name typed by hand is then read as typed. A picked label
    // also comes before an older @local:/@remote: key reading of the same text
    // (a member may be named "local:writer"), unless the key runs past it.
    const bound = bindings.filter(target => target.label && prose.startsWith(target.label, start) && boundary(target.label.toLowerCase(), prose[start + target.label.length]))
      .sort((a, b) => b.label.length - a.label.length)[0];
    const key = bound && /^(local|remote):[a-z0-9_:/.-]*/i.exec(suffix)?.[0];
    if (bound && !(key && key.length > bound.label.length)) {
      if (memberIds.has(bound.id)) ids.add(bound.id);
      else { const label = bound.label.replace(/\u00a0/g, " "); unresolved.add(label); stale.add(label); }
      pattern.lastIndex = start + bound.label.length;
      continue;
    }
    // A picker-inserted key names an exact member even if display names collide.
    // A stale key must not be read as a shorter alias such as @remote.
    const scoped = /^(local|remote):([a-z0-9_:/.-]*)/i.exec(suffix);
    if (scoped) {
      const key = `${scoped[1]}:${scoped[2]!.replace(/[.:]+$/, "")}`;
      const local = key.startsWith("local:");
      const id = local ? key.slice("local:".length) : key;
      if (memberIds.has(id) && (!local || !id.includes(":")) && strict(prose[start + scoped[0].length])) {
        ids.add(id);
        if (local) scopedLocalIds.add(id);
      } else unresolved.add(key);
      pattern.lastIndex = start + scoped[0].length;
      continue;
    }
    // A picker-written label joins its words with no-break spaces and ends at
    // an ordinary space: it names only the member whose label spans all of it.
    // Words typed after it cannot extend it ("Studio" + "2…" never reads as
    // "Studio 2"), and a label that names no member now is stale, never a
    // shorter same-named member. A no-break space before punctuation (French
    // typography) is not part of a label.
    const token = /^(?:[^\s,，。.!！?？:：;；、)）\]】」』》”’]|\u00a0(?=[^\s,，。.!！?？:：;；、)）\]】」』》”’])|[.](?=[^\s.]))+/u.exec(suffix)?.[0];
    if (token?.includes("\u00a0")) {
      // A label with no record (pasted from another message, say) names
      // only the member whose label spans all of it.
      const joined = token.replace(/\u00a0/g, " ").toLowerCase();
      const span = token.lastIndexOf("\u00a0");
      const label = names.find(name => name.length > span + 1 && joined.startsWith(name) && boundary(name, prose[start + name.length]));
      if (label) {
        const targets = aliases.get(label)!;
        if (targets.size === 1) ids.add([...targets][0]!);
        else { const shown = prose.slice(start, start + label.length).replace(/\u00a0/g, " "); unresolved.add(shown); ambiguous.add(shown); }
        pattern.lastIndex = start + label.length;
      } else {
        const shown = token.replace(/\u00a0/g, " ");
        unresolved.add(shown); stale.add(shown);
        pattern.lastIndex = start + token.length;
      }
      continue;
    }
    const name = names.find(name => lower.startsWith(name, start) && boundary(name, prose[start + name.length]));
    // Full member aliases win, including model/version names with dots or
    // slashes. A literal that only shares a member prefix is ambiguous: never
    // silently turn @A/B or @A.example into an all-member broadcast.
    const literal = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*/i.exec(suffix)?.[0]
      ?? /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+/i.exec(suffix)?.[0];
    if (literal && (!name || name.length < literal.length)) {
      if (names.some(alias => literal.toLowerCase().startsWith(alias) && /[./]/.test(literal[alias.length] ?? ''))) unresolved.add(literal);
      pattern.lastIndex = start + literal.length; continue;
    }
    // A picker label names its host after " · ". If that full label no longer
    // names a member (removed, or the host was renamed), it must not fall back
    // to a same-named member: ask for a new choice, like a stale picker key.
    const qualified = (end: number) => /^ · [^\s,，。!！?？;；、]+/u.exec(prose.slice(end))?.[0];
    if (name && qualified(start + name.length)) {
      const token = prose.slice(start, start + name.length) + qualified(start + name.length)!;
      unresolved.add(token); stale.add(token);
      pattern.lastIndex = start + name.length; continue;
    }
    if (name) {
      const targets = aliases.get(name)!;
      if (targets.size === 1) ids.add([...targets][0]!); else { const token = prose.slice(start, start + name.length); unresolved.add(token); ambiguous.add(token); }
      pattern.lastIndex = start + name.length;
    } else {
      const token = /^[^\s,，。.!！?？:：;；、)）\]】」』》”’]+/u.exec(prose.slice(start))?.[0];
      if (token) {
        const label = qualified(start + token.length);
        unresolved.add(label ? token + label : token);
        if (label) stale.add(token + label);
      }
    }
  }
  return {
    ids: [...ids], unresolved: [...unresolved],
    ...(ambiguous.size ? { ambiguous: [...ambiguous] } : {}),
    ...(scopedLocalIds.size ? { scopedLocalIds: [...scopedLocalIds] } : {}),
    ...(stale.size ? { stale: [...stale] } : {}),
  };
}
