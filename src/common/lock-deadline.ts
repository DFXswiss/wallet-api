/** Anything that runs a statement in one transaction. */
type Runner = { query(sql: string, parameters?: unknown[]): Promise<any> };

/**
 * One deadline for all lock waits of a transaction. `lock_timeout` of Postgres counts anew for every lock, so a fixed
 * one bounds each wait but not their sum: a transaction that meets several held locks waits several times as long. Set
 * again before every statement to what is left, their sum stays near the deadline: only a statement that takes more than
 * one lock can wait longer than what was left, by that again per further lock (docs/evm-foundation.md, section 9,
 * "Locks", counts them).
 */
export class LockDeadline {
  private readonly endsAt: number;

  constructor(
    private readonly tx: Runner,
    totalMs: number,
  ) {
    this.endsAt = performance.now() + totalMs;
  }

  /** Before each statement that can wait for a lock. At the end one millisecond is left: 0 would wait forever. */
  async next(): Promise<void> {
    const leftMs = Math.max(1, Math.ceil(this.endsAt - performance.now()));
    await this.tx.query(`SELECT set_config('lock_timeout', $1, true)`, [`${leftMs}ms`]);
  }

  /** The transaction with the deadline before every statement. */
  runner(): Runner {
    return {
      query: async (sql, parameters) => {
        await this.next();
        return this.tx.query(sql, parameters);
      },
    };
  }
}
