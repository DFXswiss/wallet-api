type GrantRow = {
  id: string;
  script_pubkey: string;
  status: 'pending' | 'queued' | 'confirmed' | 'failed';
  txid: string | null;
  signed_tx: string | null;
  attempt_height: number | null;
  /** When it was signed (ms), and the transaction that signed it. */
  signedAt: number | null;
  signedIn: number | null;
  submitted_at: Date | null;
  submit_count: number;
  /** The turn of the last answer of the queue. */
  checked: number | null;
  inputs: { txid: string; vout: number }[];
};

/** The rows in the order and the bounds of `submissionSlots`, of which `sql` and `params` are the statement. */
export function slotsOf<T extends { id: string; submitted_at: Date | null; checked: number | null }>(
  rows: readonly T[],
  sql: string,
  params: readonly unknown[],
): T[] {
  const [batch, , all, owed] = params as [number, number, boolean, string[]];
  const last = (row: T) => Number(sql.includes('ORDER BY "submitted_at" IS NOT NULL') && row.submitted_at !== null);
  const turns = (part: T[]) =>
    part
      .sort((a, b) => last(a) - last(b) || (a.checked ?? -1) - (b.checked ?? -1))
      .map((row, n) => ({ row, turn: n + 1 }))
      .filter(({ row, turn }) => turn <= batch || (all && row.submitted_at !== null) || owed.includes(row.id));
  const parts = sql.includes('PARTITION BY "submitted_at" IS NULL')
    ? [rows.filter((row) => row.submitted_at === null), rows.filter((row) => row.submitted_at !== null)]
    : [[...rows]];
  return parts
    .flatMap(turns)
    .sort((a, b) => a.turn - b.turn)
    .map(({ row }) => ({ ...row }));
}

/**
 * The tables `waystone_grant` and `waystone_grant_input` for the tests of the shared job without a database: the
 * statements of `WaystoneGrantStore`, each told by what only it contains.
 */
export class WaystoneGrantRows {
  readonly rows: GrantRow[] = [];
  private transaction = 0;
  private turn = 0;

  /** `signed` is told the bytes and the txid of every grant the job signs. */
  constructor(private readonly signed: (hex: string, txid: string) => void) {}

  add(id: string, script: string): void {
    this.rows.push({
      id,
      script_pubkey: script,
      status: 'pending',
      txid: null,
      signed_tx: null,
      attempt_height: null,
      signedAt: null,
      signedIn: null,
      submitted_at: null,
      submit_count: 0,
      checked: null,
      inputs: [],
    });
  }

  /** A transaction of the job begins: what it signs is not handed out in it. Answers how to roll it back. */
  begin(): () => void {
    this.transaction++;
    const before = this.rows.map((row) => ({ ...row, inputs: [...row.inputs] }));
    return () => {
      this.rows.splice(0, this.rows.length, ...before);
    };
  }

  count(status: GrantRow['status']): number {
    return this.of(status).length;
  }

  private of(...statuses: GrantRow['status'][]): GrantRow[] {
    return this.rows.filter((row) => statuses.includes(row.status));
  }

  private signedWithin(rows: GrantRow[], seconds: number): GrantRow[] {
    return rows.filter((row) => row.signedAt !== null && row.signedAt > Date.now() - seconds * 1000);
  }

  answer(sql: string, params: readonly unknown[]): unknown[] {
    if (sql.startsWith('SELECT e."txid"')) {
      // No test of this table has a grant that was signed anew.
      return [];
    }
    const queuedOnly = sql.includes(`"status" = 'queued'`);
    if (sql.startsWith('INSERT INTO "waystone_grant_input"')) {
      const [id, txid, vout] = params as [string, string, number];
      this.rows.find((row) => row.id === id)?.inputs.push({ txid, vout });
      return [];
    }
    if (sql.startsWith('UPDATE')) {
      return this.update(sql, params);
    }
    if (sql.includes('FROM "waystone_grant_input"')) {
      return this.of('queued', 'confirmed').flatMap((row) => row.inputs);
    }
    if (sql.startsWith('SELECT DISTINCT')) {
      return [];
    }
    if (sql.includes('AS "n"')) {
      return [{ n: this.signedWithin(queuedOnly ? this.of('queued') : this.rows, params[0] as number).length }];
    }
    if (sql.includes('AS "ms"')) {
      const [seconds, offset] = params as [number, number];
      const times = (queuedOnly ? this.of('queued') : this.rows).flatMap((row) => row.signedAt ?? []);
      const at = times.sort((a, b) => b - a)[offset];
      return at === undefined ? [] : [{ ms: Math.max(0, at + seconds * 1000 - Date.now()) }];
    }
    if (sql.includes('FOR UPDATE')) {
      return this.of('pending').slice(0, params[0] as number);
    }
    if (sql.includes('"signed_at" < now()')) {
      const signedBefore = this.of('queued').filter((row) => row.signedIn !== this.transaction);
      return slotsOf(signedBefore, sql, params);
    }
    if (sql.startsWith('SELECT "id", "txid"')) {
      return this.of('queued').map(({ id, txid }) => ({ id, txid }));
    }
    if (sql.startsWith('SELECT "id" FROM')) {
      return this.of('pending', 'queued').map(({ id }) => ({ id }));
    }
    throw new Error(`Unexpected statement: ${sql}`);
  }

  private update(sql: string, params: readonly unknown[]): unknown[] {
    // A deleted account, a refused grant found in a block and a reorg: no test of this table has one.
    if (/"wallet_account_id" IS NULL|= ANY\(|"height" > /.test(sql)) {
      return [];
    }
    const row = this.rows.find(({ id }) => id === params[0]) as GrantRow;
    if (sql.includes('"txid" = $3')) {
      const [, , txid, hex, , height] = params as [string, string, string, string, number, number];
      Object.assign(row, { status: 'queued', txid, signed_tx: hex, attempt_height: height });
      Object.assign(row, { signedAt: Date.now(), signedIn: this.transaction });
      this.signed(hex, txid);
      return [{ id: row.id }];
    }
    if (sql.includes('SET "submitted_at"')) {
      row.submitted_at = new Date();
      row.submit_count++;
    } else if (sql.includes('SET "queue_checked_at"')) {
      row.checked = ++this.turn;
    } else if (sql.includes(`SET "status" = 'failed'`)) {
      row.status = 'failed';
    } else if (sql.includes(`SET "status" = 'confirmed'`)) {
      row.status = 'confirmed';
    } else {
      throw new Error(`Unexpected statement: ${sql}`);
    }
    return [];
  }
}
