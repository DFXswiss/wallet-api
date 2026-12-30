import type { QueryRunner } from 'typeorm';
import { OpenCryptoPay1799520000000 } from '../../src/migrations/1799520000000-OpenCryptoPay';

// The statements of the rollback; on a database with the broadcaster: open-crypto-pay.db-spec.ts.
describe('the rollback of the OpenCryptoPay migration', () => {
  async function down(standing: number): Promise<{ statements: string[]; error?: Error }> {
    const statements: string[] = [];
    const runner = {
      query: async (sql: string) => {
        statements.push(sql.replace(/\s+/g, ' ').trim());
        return sql.includes('"standing"') ? [{ standing }] : [];
      },
    };
    try {
      await new OpenCryptoPay1799520000000().down(runner as unknown as QueryRunner);
      return { statements };
    } catch (error) {
      return { statements, error: error as Error };
    }
  }

  it('changes nothing while a transaction of the provider could be broadcast again, whatever its status', async () => {
    const { statements, error } = await down(2);
    expect(error?.message).toContain('could broadcast 2 payment(s) of the provider again');
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^LOCK TABLE .* IN ACCESS EXCLUSIVE MODE$/);
    // Only one the provider never had can never come back; no other status is named as settled.
    expect(statements[1]).toMatch(
      /WHERE "handover_until" IS NOT NULL AND NOT \("status" = 'rejected' AND "handover_sent_at" IS NULL\)$/,
    );
  });

  it('drops the columns and the table once there is none', async () => {
    const { statements, error } = await down(0);
    expect(error).toBeUndefined();
    expect(statements[statements.length - 1]).toBe('DROP TABLE "open_crypto_pay_payment"');
    expect(statements.filter((sql) => sql.includes('DROP COLUMN'))).toHaveLength(5);
  });
});
