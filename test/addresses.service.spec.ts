import { AddressesService } from '../src/addresses/addresses.service';
import { WalletFamilies } from '../src/config/wallet-families';
import { walletCodeAsync } from './bitcoin-fixtures';
import { KEY_2G, VALID_SPARK_ADDRESS, encodeSpark, sparkAddress, sparkPayload } from './spark-address.fixtures';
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
  const dataSource = {
    transaction: jest.fn(async (work: (manager: unknown) => Promise<unknown>) =>
      work({ create: (_entity: unknown, value: unknown) => value, save }),
    ),
  };
  const service = new AddressesService(repository as any, dataSource as any, families);
  return { service, repository, dataSource, save };
}

function uniqueViolation(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
}

describe('AddressesService Spark addresses', () => {
  it('stores a valid mainnet Spark address', async () => {
    const { service, save } = setup();
    await expect(service.upsert('account', { chain: 'spark', address: VALID_SPARK_ADDRESS })).resolves.toEqual({
      chain: 'spark',
      address: VALID_SPARK_ADDRESS,
    });
    expect(save).toHaveBeenCalledWith({ walletAccountId: 'account', chain: 'spark', address: VALID_SPARK_ADDRESS });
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

  it('does not apply the Spark check to other chains', async () => {
    const { service } = setup();
    await expect(service.upsert('account', { chain: 'bitcoin', address: VALID_SPARK_ADDRESS })).resolves.toEqual({
      chain: 'bitcoin',
      address: VALID_SPARK_ADDRESS,
    });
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
