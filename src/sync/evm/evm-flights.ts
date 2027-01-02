/**
 * The payments a job works on at this moment, each in a flight of its own. A run only starts flights and never waits for
 * one, so a slow answer about one payment holds neither the others nor the next run. At most `limit` are open; whoever
 * finds no room is taken when one of them lands, which `onLanded` tells at once.
 */
export class EvmFlights {
  private readonly flights = new Map<string, Promise<void>>();
  private readonly defects: unknown[] = [];
  private isStopped = false;

  constructor(
    private readonly limit: number,
    private readonly onLanded: () => void,
  ) {}

  get free(): number {
    return this.isStopped ? 0 : this.limit - this.flights.size;
  }

  /** The payments of the open flights: no run may take one of them again. */
  get ids(): string[] {
    return [...this.flights.keys()];
  }

  launch(id: string, work: () => Promise<void>): void {
    const flight = Promise.resolve()
      .then(work)
      .catch((defect) => void this.defects.push(defect))
      .then(() => {
        this.flights.delete(id);
        if (!this.isStopped) {
          this.onLanded();
        }
      });
    this.flights.set(id, flight);
  }

  /** Throws what a flight ended with that is no missing answer, so the run after it fails and says so. */
  rethrow(): void {
    if (this.defects.length > 0) {
      throw this.defects.splice(0)[0];
    }
  }

  /** Once no flight is open anymore. */
  async landed(): Promise<void> {
    while (this.flights.size > 0) {
      await Promise.all(this.flights.values());
    }
  }

  /** Starts nothing anymore; over when the last one has landed, so nothing writes after it. */
  stop(): Promise<void> {
    this.isStopped = true;
    return this.landed();
  }
}
