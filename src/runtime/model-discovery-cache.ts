/** Pi and OMP share a short cache for settled native discovery responses. Reads
 * in progress have their own lifetime so cache pressure cannot launch twice
 * for the same key. */
export class ModelDiscoveryCache<T> {
  private readonly answers = new Map<string, { expires: number; value: T }>();
  private readonly pending = new Map<string, Promise<T>>();

  get(key: string, reread: boolean, read: () => Promise<T>): Promise<T> {
    const running = this.pending.get(key);
    if (running) return running;
    const cached = this.answers.get(key);
    if (cached && !reread && cached.expires > Date.now()) return Promise.resolve(cached.value);

    const pending = read().then(value => {
      if (this.pending.get(key) === pending) {
        this.answers.delete(key);
        if (this.answers.size >= 16) this.answers.delete(this.answers.keys().next().value!);
        this.answers.set(key, { expires: Date.now() + 1000, value });
      }
      return value;
    }).finally(() => {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    });
    this.pending.set(key, pending);
    return pending;
  }

  clear(): void {
    this.answers.clear();
    this.pending.clear();
  }
}
