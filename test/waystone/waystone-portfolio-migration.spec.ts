import type { QueryRunner } from 'typeorm';
import {
  WAYSTONE_PORTFOLIO_LOCKED,
  WAYSTONE_PORTFOLIO_TRIGGERS,
  WaystonePortfolio1799581500000,
} from '../../src/migrations/1799581500000-WaystonePortfolio';
import { WAYSTONE_RUN_LOCK } from '../../src/sync/waystone/waystone-store';

// The statements of the migration; on a database, also beside a scan: test/portfolio/portfolio-waystone.db-spec.ts.
describe('the migration of the Waystone balance in the portfolio', () => {
  async function statementsOf(direction: 'up' | 'down'): Promise<string[]> {
    const statements: string[] = [];
    const runner = { query: async (sql: string) => void statements.push(sql.replace(/\s+/g, ' ').trim()) };
    await new WaystonePortfolio1799581500000()[direction](runner as unknown as QueryRunner);
    return statements;
  }

  it('locks every table that gets a trigger before it reads or creates anything, in the order a scan writes', async () => {
    const statements = await statementsOf('up');
    const lock = statements.findIndex((sql) => sql.startsWith('LOCK TABLE'));
    expect(statements[lock]).toBe(
      'LOCK TABLE "waystone_address_scan", "sync_job_state", "waystone_utxo", "waystone_node_state", ' +
        '"waystone_live_address" IN SHARE ROW EXCLUSIVE MODE',
    );
    // Before it only the check that the roles exist.
    expect(statements.slice(0, lock).filter((sql) => /waystone|CREATE (TABLE|FUNCTION|TRIGGER)/.test(sql))).toEqual([]);
    expect([...WAYSTONE_PORTFOLIO_LOCKED].sort()).toEqual(
      [...new Set(WAYSTONE_PORTFOLIO_TRIGGERS.map(([table]) => table))].sort(),
    );
  });

  it('answers no script to a role, and gives back the function of the scan it extends', async () => {
    const wallets = (await statementsOf('up')).find((sql) =>
      sql.startsWith('CREATE FUNCTION "waystone_portfolio_wallets"'),
    );
    expect(wallets).toContain('RETURNS TABLE ("account" uuid, "registration" uuid) ');
    expect(wallets).not.toContain('script');
    const forget = (statements: string[]) => statements.filter((sql) => sql.includes('"waystone_scan_forget"'));
    expect(forget(await statementsOf('up'))).toEqual([expect.stringContaining('"waystone_address_read"')]);
    expect(forget(await statementsOf('down'))).toEqual([expect.not.stringContaining('"waystone_address_read"')]);
  });

  it('leaves a mark of its channel and the transaction with every notification, which names it', async () => {
    const statements = await statementsOf('up');
    const triggers = statements.filter((sql) => sql.includes('RETURNS trigger'));
    const told = (channel: string) =>
      `INSERT INTO "waystone_portfolio_mark" ("transaction", "channel") VALUES (txid_current(), '${channel}') ` +
      `ON CONFLICT DO NOTHING; PERFORM pg_notify('${channel}', txid_current()::text);`;
    expect(triggers).toHaveLength(5);
    for (const sql of triggers) {
      expect(sql).toContain(told('waystone_portfolio'));
      expect(sql.match(/pg_notify\('waystone_portfolio', /g)).toHaveLength(1);
    }
    // One transaction can tell both, so neither mark may take the place of the other.
    expect(statements.find((sql) => sql.startsWith('CREATE TABLE "waystone_portfolio_mark"'))).toContain(
      'PRIMARY KEY ("transaction", "channel")',
    );
    // A check and a scan that only moved the time the balances become old at tell it on a channel of its own, with a mark too.
    expect(triggers.filter((sql) => sql.includes(told('waystone_portfolio_check')))).toHaveLength(2);
    expect(triggers.filter((sql) => sql.includes("pg_notify('waystone_portfolio_check'"))).toHaveLength(2);
  });

  it('waits on the way down for the run of the Waystone job first, by the lock every run takes, then for its tables', async () => {
    const [run, tables, ...rest] = await statementsOf('down');
    expect(run).toBe(`SELECT pg_advisory_xact_lock(${WAYSTONE_RUN_LOCK})`);
    expect((await statementsOf('up')).filter((sql) => sql.startsWith('LOCK TABLE'))).toEqual([tables]);
    expect(rest.filter((sql) => /LOCK/i.test(sql))).toEqual([]);
  });
});
