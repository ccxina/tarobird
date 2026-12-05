import type { Plugin } from "unified";
import type {} from "micromark-extension-math";
import type { Code, Construct } from "micromark-util-types";

const isQuote = (code: Code): boolean => code === 34 || code === 39;
const isNameStart = (code: Code): boolean => code !== null && /[a-z_]/i.test(String.fromCharCode(code));
const isDigit = (code: Code): boolean => code !== null && code >= 48 && code <= 57;

/** Feed a quoted variable to Markdown as text. Otherwise even after rejecting
 * its math pairing, leading and trailing underscores can become emphasis. */
const quotedShellVariable: Construct = {
  name: "quotedShellVariable",
  previous: isQuote,
  tokenize(effects, ok, nok) {
    const quote = this.previous;
    let braced = false;
    return start;

    function start(code: Code) {
      effects.enter("data");
      effects.consume(code);
      return open;
    }
    function open(code: Code) {
      if (code !== 123) return first(code);
      braced = true;
      effects.consume(code);
      return first;
    }
    function first(code: Code) {
      if (!isNameStart(code)) return nok(code);
      effects.consume(code);
      return name;
    }
    function name(code: Code) {
      if (isNameStart(code) || isDigit(code)) {
        effects.consume(code);
        return name;
      }
      if (!braced) return close(code);
      if (code !== 125) return nok(code);
      effects.consume(code);
      return close;
    }
    function close(code: Code) {
      if (code !== quote) return nok(code);
      effects.exit("data");
      return ok(code);
    }
  },
};

/** A shell variable can look like an opening dollar, and the next variable
 * like the close. Require a shell argument boundary between the two markers
 * before rejecting a pair: math such as `$S_0$` still uses single dollars. */
function closesAtShellVariable(raw: string, previous: Code, next: Code): boolean {
  if (next !== 123 && !isNameStart(next)) return false;
  const name = /^\$(\{[a-z_]\w*\}|[a-z_]\w*)/i.exec(raw)?.[1];
  if (!name) return false;
  const tail = raw.slice(name.length + 1, -1);
  const last = tail.at(-1);
  // Quoted arguments, path/list separators, option assignments and adjacent
  // braced parameters give evidence beyond the variable names themselves.
  return tail === "/" || tail === ":" || (!tail && next === 123 && name.startsWith("{"))
    || (isQuote(previous) && (last === '"' || last === "'") && /["'],?[ \t]/.test(tail))
    || (last === "=" && /[ \t]--?[\w-]+=$/.test(tail));
}

/** Guard the existing math tokenizer without escaping the source. Code,
 * links, escaped dollars and display math keep their Markdown semantics.
 * Rejecting a pair lets micromark parse later deliberate formulas. */
export const remarkMathBoundaries: Plugin = function () {
  const extensions = this.data().micromarkExtensions ??= [];
  for (const extension of extensions) {
    const entry = extension.text?.[36];
    for (const construct of Array.isArray(entry) ? entry : entry ? [entry] : []) {
      if (construct.name !== "mathText") continue;
      const tokenize = construct.tokenize;
      construct.tokenize = function (effects, ok, nok) {
        const previous = this.previous;
        return tokenize.call(this, effects, code => {
          const last = this.events[this.events.length - 1];
          if (last?.[0] === "exit" && last[1].type === "mathText") {
            const raw = this.sliceSerialize(last[1]);
            if (!raw.startsWith("$$") && (
              /\s/.test(raw[1] ?? "") || /\s/.test(raw[raw.length - 2] ?? "") ||
              isDigit(code) || closesAtShellVariable(raw, previous, code)
            )) return nok(code);
          }
          return ok(code);
        }, nok);
      };
    }
  }
  extensions.push({ text: { 36: quotedShellVariable } });
};
