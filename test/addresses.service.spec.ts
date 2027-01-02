import { AddressesService } from '../src/addresses/addresses.service';
import { walletError } from '../src/common/wallet-error';
import { WalletFamilies } from '../src/config/wallet-families';
import { allNetworksOn } from './wallet-networks.fixtures';
import { SparkIdentityProofs } from '../src/spark/spark-identity-proof';
import { walletCodeAsync } from './bitcoin-fixtures';
import { KEY_2G, KEY_G, VALID_SPARK_ADDRESS, encodeSpark, sparkAddress, sparkPayload } from './spark-address.fixtures';
import { ANY_SPARK_PROOF, acceptingSparkProofs, signSparkMessage } from './spark-identity-proof.fixtures';
import { allFamiliesOn, launchFamilies } from './wallet-families.fixtures';

const ADDRESS_INVALID = { status: 400, code: 'AddressInvalid' };
const ADDRESS_CONFLICT = { status: 409, code: 'AddressConflict' };

type Row = { chain: string; address: string };

function setup(families: WalletFamilies = allFamiliesOn()) {
  const repository = {
    findOneBy: jest.fn(async (): Promise<Row | null> => null),
    find: jest.fn(async (): Promise<Row[]> => []),
  };
  const save = jest.fn(async (value: unknown) => value);
  const query = jest.fn(async (_sql: string, _params: unknown[]) => []);
  const dataSource = {
    query,
    transaction: jest.fn(async (work: (manager: unknown) => Promise<unknown>) =>
      work({ create: (_entity: unknown, value: unknown) => value, save, query }),
    ),
  };
  const proofs = acceptingSparkProofs();
  const service = new AddressesService(repository as any, dataSource as any, families, proofs, allNetworksOn(families));
  return { service, repository, dataSource, save, query, proofs };
}

/** The challenges of SparkStore in memory, for the real SparkIdentityProofs. */
function memoryChallenges() {
  const rows = new Map<string, { identity: string; challenge: string }>();
  return {
    issueIdentityChallenge: jest.fn(async (account: string, purpose: string, identity: string, challenge: string) => {
      rows.set(`${account}/${purpose}`, { identity, challenge });
      return { expiresAt: new Date(Date.now() + 120_000) };
    }),
    takeIdentityChallenge: jest.fn(async (account: string, purpose: string, identity: string, challenge: string) => {
      const row = rows.get(`${account}/${purpose}`);
      if (row?.challenge !== challenge) {
        return false;
      }
      rows.delete(`${account}/${purpose}`);
      return row.identity === identity;
    }),
  };
}

function uniqueViolation(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
}

describe('AddressesService Spark addresses', () => {
  it('stores a valid mainnet Spark address once its identity is proven', async () => {
    const { service, save, proofs } = setup();
    await expect(
      service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS, ...ANY_SPARK_PROOF }),
    ).resolves.toEqual({
      chain: 'spark',
      address: VALID_SPARK_ADDRESS,
    });
    expect(proofs.verify).toHaveBeenCalledWith('account', 'address', KEY_G, ANY_SPARK_PROOF);
    expect(save).toHaveBeenCalledWith({ walletAccountId: 'account', chain: 'spark', address: VALID_SPARK_ADDRESS });
  });

  it('stores nothing when the proof is refused', async () => {
    const { service, repository, dataSource, proofs } = setup();
    proofs.verify.mockRejectedValueOnce(walletError(403, 'SparkIdentityProofInvalid'));
    await expect(
      walletCodeAsync(() => service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })),
    ).resolves.toEqual({ status: 403, code: 'SparkIdentityProofInvalid' });
    expect(proofs.verify).toHaveBeenCalledWith('account', 'address', KEY_G, {
      challenge: undefined,
      signature: undefined,
    });
    expect(repository.findOneBy).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  // Regression (wallet-api:spark:identity-binding-without-proof-of-possession): another user's public Spark address
  // was stored for any account, with no proof that the account's device holds the identity key.
  it("refuses another user's Spark address: the account cannot sign a challenge for that identity", async () => {
    const families = allFamiliesOn();
    const save = jest.fn(async (value: unknown) => value);
    const repository = { findOneBy: jest.fn(async () => null), find: jest.fn() };
    const dataSource = {
      transaction: jest.fn(async (work: (manager: unknown) => Promise<unknown>) =>
        work({ create: (_entity: unknown, value: unknown) => value, save }),
      ),
    };
    const proofs = new SparkIdentityProofs(memoryChallenges());
    const service = new AddressesService(
      repository as any,
      dataSource as any,
      families,
      proofs,
      allNetworksOn(families),
    );
    const victim = sparkAddress(KEY_2G);

    // Without a proof.
    await expect(
      walletCodeAsync(() => service.upsert('attacker', { chain: 'spark', address: victim })),
    ).resolves.toEqual({ status: 400, code: 'SparkIdentityProofRequired' });
    // With a challenge for the victim's identity, signed by the attacker's own key (the secret 3).
    const issued = await proofs.issue('attacker', 'address', KEY_2G);
    await expect(
      walletCodeAsync(() =>
        service.upsert('attacker', {
          chain: 'spark',
          address: victim,
          challenge: issued.challenge,
          signature: signSparkMessage(3n, issued.message),
        }),
      ),
    ).resolves.toEqual({ status: 403, code: 'SparkIdentityProofInvalid' });
    expect(save).not.toHaveBeenCalled();

    // The owner of the key (the secret 2) proves it and stores the address.
    const owned = await proofs.issue('owner', 'address', KEY_2G);
    await expect(
      service.upsert('owner', {
        chain: 'spark',
        address: victim,
        challenge: owned.challenge,
        signature: signSparkMessage(2n, owned.message),
      }),
    ).resolves.toEqual({ chain: 'spark', address: victim });
    expect(save).toHaveBeenCalledWith({ walletAccountId: 'owner', chain: 'spark', address: victim });
  });

  it.each([
    ['a placeholder', 'sp1example'],
    ['an empty string', ''],
    ['an upper-case address', VALID_SPARK_ADDRESS.toUpperCase()],
    ['a testnet address', encodeSpark(sparkPayload(KEY_2G), 'sparkt')],
    ['a regtest address', encodeSpark(sparkPayload(KEY_2G), 'sparkrt')],
    ['an address with invoice fields', encodeSpark([...sparkPayload(KEY_2G), 0x12, 0x02, 0x08, 0x01])],
    ['a Bitcoin address', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'],
  ])('refuses %s with 400 AddressInvalid before any database access', async (_case, address) => {
    const { service, repository, dataSource } = setup();
    await expect(walletCodeAsync(() => service.upsert('account', { chain: 'spark', address }))).resolves.toEqual(
      ADDRESS_INVALID,
    );
    expect(repository.findOneBy).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('refuses an invalid Spark address with 403 while the family is off', async () => {
    const { service, repository } = setup(launchFamilies());
    await expect(walletCodeAsync(() => service.upsert('account', { chain: 'spark', address: 'x' }))).resolves.toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
    expect(repository.findOneBy).not.toHaveBeenCalled();
  });

  it('does not apply the Spark checks to other chains', async () => {
    const { service, proofs } = setup();
    const address = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
    await expect(service.upsert('account', { chain: 'bitcoin', address })).resolves.toEqual({
      chain: 'bitcoin',
      address,
    });
    expect(proofs.verify).not.toHaveBeenCalled();
  });
});

describe('AddressesService EVM addresses', () => {
  const CHECKSUMMED = '0x52908400098527886E0F7030069857D2E4169EE7';
  const LOWER = CHECKSUMMED.toLowerCase();
  const MIXED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  const put = (service: AddressesService, address: string) => service.upsert('account', { chain: 'ethereum', address });

  it('stores an address as it came, and makes it known to the sync service in lower case', async () => {
    const { service, save, query, dataSource } = setup();
    await expect(put(service, MIXED)).resolves.toEqual({ chain: 'ethereum', address: MIXED });
    expect(save).toHaveBeenCalledWith({ walletAccountId: 'account', chain: 'ethereum', address: MIXED });
    expect(query.mock.calls).toEqual([
      [expect.stringContaining('INSERT INTO "evm_account_address"'), ['account', MIXED.toLowerCase()]],
    ]);
    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a placeholder', '0xexample'],
    ['a short one', '0x1234'],
    ['a wrong checksum', MIXED.replace('5aA', '5Aa')],
    ['the zero address', `0x${'0'.repeat(40)}`],
    ['a Spark address', VALID_SPARK_ADDRESS],
  ])('refuses %s with 400 AddressInvalid before any database access', async (_case, address) => {
    const { service, repository, dataSource } = setup();
    await expect(walletCodeAsync(() => put(service, address))).resolves.toEqual(ADDRESS_INVALID);
    expect(repository.findOneBy).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('answers 403 for an invalid one while the family is off, as before', async () => {
    const { service } = setup(launchFamilies());
    await expect(walletCodeAsync(() => put(service, 'x'))).resolves.toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
  });

  it('takes another case of the stored address for the same one, and makes it known again', async () => {
    const { service, repository, dataSource, query } = setup();
    repository.findOneBy.mockResolvedValue({ chain: 'ethereum', address: CHECKSUMMED });
    await expect(put(service, LOWER)).resolves.toEqual({ chain: 'ethereum', address: CHECKSUMMED });
    expect(query).toHaveBeenCalledWith(expect.any(String), ['account', LOWER]);
    expect(dataSource.transaction).not.toHaveBeenCalled();
    await expect(walletCodeAsync(() => put(service, MIXED))).resolves.toEqual(ADDRESS_CONFLICT);
  });

  it('answers the address a concurrent request stored in another case', async () => {
    const { service, repository, save } = setup();
    save.mockRejectedValueOnce(uniqueViolation());
    repository.findOneBy.mockResolvedValueOnce(null).mockResolvedValueOnce({ chain: 'ethereum', address: CHECKSUMMED });
    await expect(put(service, LOWER)).resolves.toEqual({ chain: 'ethereum', address: CHECKSUMMED });
  });
});

describe('AddressesService upsert', () => {
  const other = sparkAddress(KEY_2G);

  it('returns the stored address when the same one is sent again', async () => {
    const { service, repository, dataSource } = setup();
    repository.findOneBy.mockResolvedValueOnce({ chain: 'spark', address: VALID_SPARK_ADDRESS });
    await expect(service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })).resolves.toEqual({
      chain: 'spark',
      address: VALID_SPARK_ADDRESS,
    });
    expect(repository.findOneBy).toHaveBeenCalledWith({ walletAccountId: 'account', chain: 'spark' });
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('refuses another address for a chain that already has one with 409', async () => {
    const { service, repository, dataSource } = setup();
    repository.findOneBy.mockResolvedValueOnce({ chain: 'spark', address: other });
    await expect(
      walletCodeAsync(() => service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })),
    ).resolves.toEqual(ADDRESS_CONFLICT);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('returns the address a concurrent request stored with the same value', async () => {
    const { service, repository, save } = setup();
    save.mockRejectedValueOnce(uniqueViolation());
    repository.findOneBy
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ chain: 'spark', address: VALID_SPARK_ADDRESS });
    await expect(service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })).resolves.toEqual({
      chain: 'spark',
      address: VALID_SPARK_ADDRESS,
    });
    expect(repository.findOneBy).toHaveBeenCalledTimes(2);
  });

  it('refuses with 409 when a concurrent request stored another address', async () => {
    const { service, repository, save } = setup();
    save.mockRejectedValueOnce(uniqueViolation());
    repository.findOneBy.mockResolvedValueOnce(null).mockResolvedValueOnce({ chain: 'spark', address: other });
    await expect(
      walletCodeAsync(() => service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })),
    ).resolves.toEqual(ADDRESS_CONFLICT);
  });

  it('refuses with 409 when the conflicting row is gone on the second read', async () => {
    const { service, repository, save } = setup();
    save.mockRejectedValueOnce(uniqueViolation());
    repository.findOneBy.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(
      walletCodeAsync(() => service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })),
    ).resolves.toEqual(ADDRESS_CONFLICT);
  });

  it('passes any other database error on unchanged', async () => {
    const { service, repository, save } = setup();
    const failure = new Error('connection lost');
    save.mockRejectedValueOnce(failure);
    await expect(service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })).rejects.toBe(failure);
    expect(repository.findOneBy).toHaveBeenCalledTimes(1);
  });
});

describe('AddressesService list', () => {
  it('lists the stored addresses of families that are on, ordered by chain', async () => {
    const { service, repository } = setup(launchFamilies());
    repository.find.mockResolvedValueOnce([
      { chain: 'bitcoin', address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' },
      { chain: 'spark', address: VALID_SPARK_ADDRESS },
    ]);
    await expect(service.list('account')).resolves.toEqual([
      { chain: 'bitcoin', address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' },
    ]);
    expect(repository.find).toHaveBeenCalledWith({ where: { walletAccountId: 'account' }, order: { chain: 'ASC' } });
  });
});
