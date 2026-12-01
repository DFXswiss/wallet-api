/** Timers the test fires by hand. */
export class ManualTimers {
  private readonly tasks = new Map<number, { callback: () => void; ms: number }>();
  private nextId = 1;

  setTimeout = (callback: () => void, ms: number): number => {
    const id = this.nextId++;
    this.tasks.set(id, { callback, ms });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.tasks.delete(handle as number);
  };

  delays(): number[] {
    return [...this.tasks.values()].map((task) => task.ms);
  }

  get size(): number {
    return this.tasks.size;
  }

  /** Fires every pending timer once and lets the promises it started settle. */
  async fire(): Promise<void> {
    const tasks = [...this.tasks.values()];
    this.tasks.clear();
    tasks.forEach((task) => task.callback());
    await settle();
  }
}

export async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
