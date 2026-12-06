type QueueEntry<TPayload, TState> = {
  state: TState;
  pending?: TPayload;
  timer?: ReturnType<typeof setTimeout>;
  task?: Promise<void>;
  closing?: boolean;
};

export class DebouncedKeyedQueue<TPayload, TState> {
  private readonly entries = new Map<string, QueueEntry<TPayload, TState>>();

  constructor(
    private readonly delayMs: number,
    private readonly runner: (state: TState, payload: TPayload, hasPending: () => boolean) => Promise<void>,
    private readonly onError: (state: TState, payload: TPayload, error: unknown) => void,
  ) {}

  get(key: string): TState | undefined {
    const entry = this.entries.get(key);
    return entry && !entry.closing ? entry.state : undefined;
  }

  setState(key: string, state: TState): void {
    this.entries.set(key, { state });
  }

  schedule(key: string, state: TState, payload: TPayload): void {
    let entry = this.entries.get(key);
    if (entry?.closing) return;
    if (!entry) {
      entry = { state };
      this.entries.set(key, entry);
    } else {
      entry.state = state;
    }
    entry.pending = payload;
    this.arm(key, entry);
  }

  deleteIfIdle(key: string): void {
    const entry = this.entries.get(key);
    if (entry && !entry.pending && !entry.timer && !entry.task) {
      this.entries.delete(key);
    }
  }

  async forget(key: string, cleanup: (state: TState) => Promise<void>): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.closing = true;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.pending = undefined;
    await entry.task?.catch(() => {});
    if (this.entries.get(key) !== entry) return;
    try {
      await cleanup(entry.state);
    } finally {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    }
  }

  private arm(key: string, entry: QueueEntry<TPayload, TState>): void {
    if (entry.timer || entry.task || !entry.pending || entry.closing) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.closing || !entry.pending) return;
      const payload = entry.pending;
      entry.pending = undefined;
      const task = this.runner(entry.state, payload, () => !!entry.pending);
      entry.task = task;
      void task
        .catch(error => this.onError(entry.state, payload, error))
        .finally(() => {
          entry.task = undefined;
          if (!entry.closing && this.entries.get(key) === entry) {
            this.arm(key, entry);
          }
        });
    }, this.delayMs);
  }
}
