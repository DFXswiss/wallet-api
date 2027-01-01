import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { parseSecretId } from '../encrypted-secret/encrypted-secret.format';
import { MAX_ADDRESSES_PER_CONTACT, MAX_CONTACT_NAME_LENGTH } from '../migrations/1799492160000-WalletContacts';
import {
  DEFAULT_WALLET_SETTINGS,
  WalletNetworkMode,
  WalletSettingsService,
} from '../wallet-settings/wallet-settings.service';
import { ContactAddresses, RecognisedAddress } from './contact-addresses';
import type { ContactDto, ContactListDto } from './contacts.dto';
import { ContactsStore, MAX_CONTACTS, StoredContact, contactVersion } from './contacts.store';

/** Any control character (Unicode category Cc): refused in a name. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** The longest `version` a change or a deletion may name; the service answers shorter ones. */
const MAX_VERSION_LENGTH = 64;

/** Orders names without regard to case; accents count. */
const NAME_ORDER = new Intl.Collator('en', { sensitivity: 'accent' });

/** The name of a request, trimmed: 1 to 64 characters (code points, as the column counts them), no control character. */
function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  const length = [...name].length;
  if (length < 1 || length > MAX_CONTACT_NAME_LENGTH || CONTROL_CHARACTER.test(name)) {
    throw walletError(400, 'ContactNameInvalid');
  }
  return name;
}

/** The version a change or a conditional deletion names, or none: a text of 1 to {@link MAX_VERSION_LENGTH} characters (400 `BadRequest`). */
function parseVersion(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_VERSION_LENGTH) {
    throw walletError(400, 'BadRequest');
  }
  return value;
}

/** The text of one entry of `addresses`: an object with the field `address` alone, a string. */
function entryText(entry: unknown, index: number): string {
  const fields = typeof entry === 'object' && entry !== null ? Object.keys(entry) : [];
  const address = (entry as { address?: unknown } | null)?.address;
  if (fields.length !== 1 || typeof address !== 'string') {
    throw walletError(400, 'ContactAddressesInvalid', { index });
  }
  return address;
}

function parseId(raw: string): string {
  try {
    return parseSecretId(raw);
  } catch {
    // No contact has such an id; the answer is the one for an unknown id.
    throw walletError(404, 'ContactNotFound');
  }
}

/**
 * The contact book of a wallet account (README.md, "Contacts"): the checks of a request and the answers of the routes.
 * It reads and writes only the database of this service and logs nothing: a name and an address are personal data of a
 * third party.
 */
@Injectable()
export class ContactsService {
  constructor(
    private readonly store: ContactsStore,
    private readonly addresses: ContactAddresses,
    private readonly settings: WalletSettingsService,
    private readonly features: WalletFeatures,
  ) {}

  async list(walletAccountId: string): Promise<ContactListDto> {
    const [mode, stored] = await Promise.all([this.networkMode(walletAccountId), this.store.list(walletAccountId)]);
    return {
      contacts: stored
        .sort((a, b) => NAME_ORDER.compare(a.name, b.name) || (a.id < b.id ? -1 : 1))
        .map((contact) => this.answer(contact, mode)),
      limits: {
        contacts: MAX_CONTACTS,
        addressesPerContact: MAX_ADDRESSES_PER_CONTACT,
        nameLength: MAX_CONTACT_NAME_LENGTH,
      },
    };
  }

  async create(walletAccountId: string, body: { name?: unknown; addresses?: unknown }): Promise<ContactDto> {
    const name = parseName(body.name);
    const addresses = this.parseAddresses(body.addresses);
    // Read before the write, so nothing can fail between a stored contact and its answer.
    const mode = await this.networkMode(walletAccountId);
    return this.answer(await this.store.create(walletAccountId, name, addresses), mode);
  }

  /**
   * Changes the fields the body names, at least one (400 `BadRequest`). `version`, when the body has it, is the
   * `version` of the contact the change was made from, a text of 1 to 64 characters (400 `BadRequest`): the change is
   * then made only while the contact still is that one (409 `ContactChanged`, `ContactsStore.change`).
   */
  async change(
    walletAccountId: string,
    rawId: string,
    body: { name?: unknown; addresses?: unknown; version?: unknown },
  ): Promise<ContactDto> {
    const id = parseId(rawId);
    const version = parseVersion(body.version);
    if (body.name === undefined && body.addresses === undefined) {
      throw walletError(400, 'BadRequest');
    }
    const name = body.name === undefined ? undefined : parseName(body.name);
    const addresses = body.addresses === undefined ? undefined : this.parseAddresses(body.addresses);
    const mode = await this.networkMode(walletAccountId);
    return this.answer(await this.store.change(walletAccountId, id, name, addresses, version), mode);
  }

  /** Deletes the contact whatever it is now. */
  async delete(walletAccountId: string, rawId: string): Promise<void> {
    await this.store.delete(walletAccountId, parseId(rawId));
  }

  /**
   * Deletes the contact only while it still is the one the user saw. `version` is the `version` of that contact, a text
   * of 1 to 64 characters, and it is required (400 `BadRequest`): 409 `ContactChanged` when the contact is another one
   * by now (`ContactsStore.delete`).
   */
  async deleteUnchanged(walletAccountId: string, rawId: string, body?: { version?: unknown } | null): Promise<void> {
    const id = parseId(rawId);
    // A request without a body names no version either.
    const version = parseVersion((Object(body) as { version?: unknown }).version);
    if (version === undefined) {
      throw walletError(400, 'BadRequest');
    }
    await this.store.delete(walletAccountId, id, version);
  }

  /**
   * The addresses of a request: a list (400 `ContactAddressesInvalid`) of 1 to 10 entries (400 `ContactAddressLimit`),
   * then each entry in turn: its shape, what it is (`ContactAddresses.read`), and whether an entry before it is the
   * same address (409 `ContactAddressDuplicate`). The first refusal answers, with the position of its entry.
   */
  private parseAddresses(value: unknown): RecognisedAddress[] {
    if (!Array.isArray(value) || value.length === 0) {
      throw walletError(400, 'ContactAddressesInvalid');
    }
    if (value.length > MAX_ADDRESSES_PER_CONTACT) {
      throw walletError(400, 'ContactAddressLimit');
    }
    const seen = new Set<string>();
    return value.map((entry, index) => {
      const recognised = this.addresses.read(entryText(entry, index), index);
      if (seen.has(recognised.address)) {
        throw walletError(409, 'ContactAddressDuplicate', { index });
      }
      seen.add(recognised.address);
      return recognised;
    });
  }

  /** The network mode the account's wallet shows: its setting, or mainnet while the settings are off and none shows. */
  private async networkMode(walletAccountId: string): Promise<WalletNetworkMode> {
    if (!this.features.isEnabled('walletSettings')) {
      return DEFAULT_WALLET_SETTINGS.networkMode;
    }
    return (await this.settings.get(walletAccountId)).networkMode;
  }

  private answer({ id, name, addresses, created, updated }: StoredContact, mode: WalletNetworkMode): ContactDto {
    return {
      id,
      name,
      version: contactVersion({ name, addresses }),
      addresses: addresses.map((entry) => {
        const reason = this.addresses.unusable(entry.kind, entry.network, mode);
        return {
          id: entry.id,
          address: entry.address,
          kind: entry.kind,
          family: entry.family,
          network: entry.network,
          usable: reason === undefined,
          ...(reason ? { reason } : {}),
          created: entry.created.toISOString(),
        };
      }),
      created: created.toISOString(),
      updated: updated.toISOString(),
    };
  }
}
