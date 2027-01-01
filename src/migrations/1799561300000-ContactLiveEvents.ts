import { MigrationInterface, QueryRunner } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from '../live-events/live-events.channel';

export const CONTACT_CHANGED_FUNCTION = 'wallet_contact_changed';

/** The triggers of the contact book: every write of a row of either table. */
export const CONTACT_LIVE_TRIGGERS = [
  { name: 'wallet_contact_changed', table: 'wallet_contact', events: 'INSERT OR UPDATE OR DELETE' },
  // An address is never updated, only replaced (the grants of `1799492160000-WalletContacts`).
  { name: 'wallet_contact_address_changed', table: 'wallet_contact_address', events: 'INSERT OR DELETE' },
] as const;

/**
 * Live event of the contact book (README.md, "Live events" and "Contacts"): every write that adds, changes or deletes a
 * contact of an account, or an address of one, sends `NOTIFY wallet_account_changed, '<account id>:contacts'` in its
 * transaction, as the triggers of `1799210000000-LiveAccountEvents` do. So the open wallets of the account on every
 * device learn of the change when it is committed, and never of a write that was refused and rolled back. Postgres folds
 * the equal notifications of one transaction into one: a contact saved with ten addresses is one event.
 *
 * The payload holds the internal account id and the kind only: no name, no address and no id of a contact. The client
 * reads the list again (`GET /v1/wallet/contacts`).
 *
 * Triggers, not calls in the code of the routes, so no writer can forget one, also a later one. The function is this
 * migration's own: `1799210000000-LiveAccountEvents` drops its functions without their dependents when it goes down. It
 * runs with the rights of the writer and reads no table; `EXECUTE` is revoked from `PUBLIC`, which does not stop a
 * trigger, only a direct call. The contacts of an account that is deleted go with it and notify that account once more;
 * no stream of it is open then.
 */
export class ContactLiveEvents1799561300000 implements MigrationInterface {
  name = 'ContactLiveEvents1799561300000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE FUNCTION "${CONTACT_CHANGED_FUNCTION}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', OLD."wallet_account_id"::text || ':contacts');
        ELSE
          PERFORM pg_notify('${LIVE_EVENTS_CHANNEL}', NEW."wallet_account_id"::text || ':contacts');
        END IF;
        RETURN NULL;
      END
    $$`);
    await queryRunner.query(`REVOKE ALL ON FUNCTION "${CONTACT_CHANGED_FUNCTION}"() FROM PUBLIC`);
    for (const trigger of CONTACT_LIVE_TRIGGERS) {
      await queryRunner.query(
        `CREATE TRIGGER "${trigger.name}" AFTER ${trigger.events} ON "${trigger.table}"
         FOR EACH ROW EXECUTE FUNCTION "${CONTACT_CHANGED_FUNCTION}"()`,
      );
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const trigger of CONTACT_LIVE_TRIGGERS) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "${trigger.name}" ON "${trigger.table}"`);
    }
    await queryRunner.query(`DROP FUNCTION IF EXISTS "${CONTACT_CHANGED_FUNCTION}"()`);
  }
}
