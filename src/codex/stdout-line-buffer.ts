/** Framer for already decoded subprocess stdout. Lengths are UTF-16 code
 * units, matching the limits used by the Codex and Claude adapters. */
export class StdoutLineBuffer {
  private blocks: string[] = [];
  private fragments: string[] = [];
  private structured = false;
  private length = 0;

  constructor(private readonly matchesStructuredPrefix: (text: string) => boolean) {}

  get pendingLength(): number { return this.length; }

  push(chunk: string): string[] {
    const lines = chunk.split("\n");
    if (lines.length === 1) {
      this.append(chunk);
      return [];
    }
    if (this.length) {
      this.append(lines[0]!);
      lines[0] = this.takePending();
    }
    this.append(lines.pop()!);
    return lines;
  }

  hasStructuredPrefix(): boolean {
    // These protocol patterns only match a fixed prefix. Once matched, more
    // text on the same line cannot change the result.
    this.structured ||= this.matchesStructuredPrefix(this.joinFragments());
    return this.structured;
  }

  takePending(): string {
    const line = this.joinFragments();
    this.clear();
    return line;
  }

  clear(): void {
    this.blocks = [];
    this.fragments = [];
    this.length = 0;
    this.structured = false;
  }

  private append(text: string): void {
    if (!text) return;
    this.fragments.push(text);
    this.length += text.length;
    // Keep the fragment table small even when stdout arrives in tiny chunks.
    if (this.fragments.length === 256) {
      this.blocks.push(this.fragments.join(""));
      this.fragments = [];
    }
  }

  private joinFragments(): string {
    if (!this.blocks.length && this.fragments.length < 2) return this.fragments[0] ?? "";
    const text = this.blocks.length
      ? this.blocks.join("") + this.fragments.join("")
      : this.fragments.join("");
    this.blocks = [];
    this.fragments = [text];
    return text;
  }
}
