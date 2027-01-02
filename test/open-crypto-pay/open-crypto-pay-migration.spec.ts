import type { QueryRunner } from 'typeorm';
import { OpenCryptoPay1799552160000 } from '../../src/migrations/1799552160000-OpenCryptoPay';
import { OpenCryptoPaySend1799556360000 } from '../../src/migrations/1799556360000-OpenCryptoPaySend';
import {
  OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE,
  OpenCryptoPayEvm1799583000000,
} from '../../src/migrations/1799583000000-OpenCryptoPayEvm';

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
      await new OpenCryptoPay1799552160000().down(runner as unknown as QueryRunner);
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
    expect(statements.filter((sql) => sql.includes('DROP COLUMN'))).toHaveLength(6);
  });
});

// On a database with rows stored before: open-crypto-pay.db-spec.ts.
describe('the migration that names the payment of a Lightning send', () => {
  async function statementsOf(direction: 'up' | 'down'): Promise<string[]> {
    const statements: string[] = [];
    const runner = { query: async (sql: string) => void statements.push(sql.replace(/\s+/g, ' ').trim()) };
    await new OpenCryptoPaySend1799556360000()[direction](runner as unknown as QueryRunner);
    return statements;
  }

  it('lets the endpoints insert the payment and nobody change it, and fills it in lookups before sends', async () => {
    const statements = await statementsOf('up');
    expect(statements.slice(0, 4)).toEqual([
      'ALTER TABLE "lnurl_lookup" ADD COLUMN "open_crypto_pay_id" uuid',
      'GRANT INSERT ("open_crypto_pay_id") ON "lnurl_lookup" TO "wallet_api"',
      'ALTER TABLE "spark_send_request" ADD COLUMN "open_crypto_pay_id" uuid',
      'GRANT INSERT ("open_crypto_pay_id") ON "spark_send_request" TO "wallet_api"',
    ]);
    expect(statements.slice(4).map((sql) => /^UPDATE "(\w+)"/.exec(sql)?.[1])).toEqual([
      'lnurl_lookup',
      'lnurl_lookup',
      'spark_send_request',
    ]);
  });

  it('drops only its columns', async () => {
    expect(await statementsOf('down')).toEqual([
      'ALTER TABLE "lnurl_lookup" DROP COLUMN "open_crypto_pay_id"',
      'ALTER TABLE "spark_send_request" DROP COLUMN "open_crypto_pay_id"',
    ]);
  });
});

// On a database with the broadcaster of the EVM networks: evm-payments.db-spec.ts.
describe('the migration of OpenCryptoPay on the EVM networks', () => {
  async function run(direction: 'up' | 'down', standing = 0): Promise<{ statements: string[]; error?: Error }> {
    const statements: string[] = [];
    const runner = {
      query: async (sql: string) => {
        statements.push(sql.replace(/\s+/g, ' ').trim());
        return sql.includes('"standing"') ? [{ standing }] : [];
      },
    };
    try {
      await new OpenCryptoPayEvm1799583000000()[direction](runner as unknown as QueryRunner);
      return { statements };
    } catch (error) {
      return { statements, error: error as Error };
    }
  }

  it('adds only columns that are null for every other payment, and lets the sync service write the hand-over', async () => {
    const { statements, error } = await run('up');
    expect(error).toBeUndefined();
    const added = statements.filter((sql) => sql.includes('ADD COLUMN'));
    expect(added).toHaveLength(5);
    for (const table of ['evm_prepared_payment', 'evm_outgoing_transaction']) {
      expect(added).toContain(
        `ALTER TABLE "${table}" ADD COLUMN "open_crypto_pay_id" uuid NULL CONSTRAINT "FK_${table}_open_crypto_pay" ` +
          'REFERENCES "open_crypto_pay_payment"("id") ON DELETE SET NULL',
      );
    }
    // Only the payment itself is one its provider broadcasts, never a speed-up or a cancellation.
    expect(added).toContain(
      'ALTER TABLE "evm_prepared_payment" ADD COLUMN "handover_until" timestamptz NULL CONSTRAINT ' +
        `"CHK_evm_prepared_payment_handover_until" CHECK ("handover_until" IS NULL OR "kind" = 'payment')`,
    );
    expect(added).toContain(
      'ALTER TABLE "evm_outgoing_transaction" ADD COLUMN "handover_until" timestamptz NULL CONSTRAINT ' +
        '"CHK_evm_outgoing_transaction_handover_until" CHECK ("handover_until" IS NULL OR "version" = 0)',
    );
    expect(added[4]).toContain('ADD COLUMN "handover_attempts" integer NOT NULL DEFAULT 0');
    // Since when no node shows what the provider accepted: of such a row only.
    expect(added[4]).toMatch(
      /ADD COLUMN "handover_unseen_since" timestamptz NULL\s+CONSTRAINT "CHK_evm_outgoing_transaction_handover_unseen_since"\s+CHECK \("handover_unseen_since" IS NULL OR "handover_until" IS NOT NULL\)/,
    );
    expect(OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE).toContain('handover_unseen_since');
    // No column without a default that is not null: the rows stored before stay valid.
    expect(added.every((sql) => !/ADD COLUMN "\w+" \w+ NOT NULL(?! DEFAULT)/.test(sql))).toBe(true);
    expect(statements[statements.length - 1]).toBe(
      `GRANT UPDATE (${OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE.map((column) => `"${column}"`).join(', ')}) ` +
        'ON "evm_outgoing_transaction" TO "wallet_sync"',
    );
    expect(statements.filter((sql) => sql.startsWith('CREATE INDEX'))).toHaveLength(3);
  });

  it('is not rolled back while a transaction of the provider could be broadcast again, whatever its status', async () => {
    const { statements, error } = await run('down', 3);
    expect(error?.message).toContain('could broadcast 3 payment(s) of the provider again');
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^LOCK TABLE .* IN ACCESS EXCLUSIVE MODE$/);
    expect(statements[1]).toMatch(
      /WHERE "handover_until" IS NOT NULL AND NOT \("status" = 'rejected' AND "handover_sent_at" IS NULL\)$/,
    );
  });

  it('ends what was prepared and not submitted, then drops only its columns', async () => {
    const { statements, error } = await run('down');
    expect(error).toBeUndefined();
    expect(statements[2]).toBe(
      'UPDATE "evm_prepared_payment" SET "expires_at" = now() ' +
        'WHERE "handover_until" IS NOT NULL AND "submitted_at" IS NULL AND "expires_at" > now()',
    );
    expect(statements.slice(3)).toEqual([
      ...OPEN_CRYPTO_PAY_EVM_SYNC_UPDATE.map(
        (column) => `ALTER TABLE "evm_outgoing_transaction" DROP COLUMN IF EXISTS "${column}"`,
      ),
      'ALTER TABLE "evm_prepared_payment" DROP COLUMN IF EXISTS "handover_until"',
      'ALTER TABLE "evm_prepared_payment" DROP COLUMN IF EXISTS "open_crypto_pay_id"',
      'ALTER TABLE "evm_outgoing_transaction" DROP COLUMN IF EXISTS "handover_until"',
      'ALTER TABLE "evm_outgoing_transaction" DROP COLUMN IF EXISTS "open_crypto_pay_id"',
    ]);
  });
});
