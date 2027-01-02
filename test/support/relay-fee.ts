/**
 * Stands in for the sync service (`BitcoinStore.saveRelayFee`) on a test database without one: the lowest fee rate the node
 * relays is `rate` (sat/vB, null: the node gives none), read at `readAt` (SQL) by the database clock.
 * `owner` is a connection of the owner of the schema.
 */
export async function storeRelayFee(
  owner: { query(sql: string, params?: unknown[]): Promise<unknown> },
  rate: number | null,
  readAt = 'clock_timestamp()',
): Promise<void> {
  await owner.query(
    `INSERT INTO "btc_relay_fee" ("blockchain", "rate", "read_at") VALUES ('BitcoinRegtest', $1, ${readAt})
     ON CONFLICT ("blockchain") DO UPDATE SET "rate" = EXCLUDED."rate", "read_at" = EXCLUDED."read_at"`,
    [rate],
  );
}
