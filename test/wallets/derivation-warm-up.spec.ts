import { Test } from '@nestjs/testing';
import { DerivationWarmUp, WARM_UP_KEY } from '../../src/wallets/derivation-warm-up';
import * as walletKeys from '../../src/wallets/wallet-keys';
import { WalletsModule } from '../../src/wallets/wallets.module';

jest.mock('../../src/wallets/wallet-keys', () => {
  const actual = jest.requireActual('../../src/wallets/wallet-keys');
  return { ...actual, candidateAddresses: jest.fn(actual.candidateAddresses) };
});

describe('the warm-up of the key derivation', () => {
  const derive = jest.mocked(walletKeys.candidateAddresses);

  it('derives the published key in every script type when the service starts, before it listens', async () => {
    const moduleRef = await Test.createTestingModule({ providers: [DerivationWarmUp] }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    expect(derive).not.toHaveBeenCalled();
    // `listen` runs `init` first, and only then opens the port.
    await app.init();
    expect(derive).toHaveBeenCalled();
    const [candidates] = derive.mock.calls[0];
    expect(candidates.map(({ parsed }) => parsed.scriptType)).toEqual(['wpkh', 'tr', 'sh-wpkh', 'pkh']);
    expect(candidates[0].descriptor).toContain(WARM_UP_KEY);
    const addresses = derive.mock.results[0].value as string[][];
    expect(addresses.map((group) => group.length)).toEqual([20, 20, 20, 20]);
    // The first receive and the first change address of each script type; the P2PKH ones are BIP-44 of the mnemonic.
    expect(addresses.map((group) => [group[0], group[10]])).toEqual([
      ['bc1qmxrw6qdh5g3ztfcwm0et5l8mvws4eva24kmp8m', 'bc1qht5nernlk6pyytfy0q935y492rhlg28jhggde9'],
      [
        'bc1plguuppjuw5uk2rpyjnnzvwsuvy5ctswns9fsvhrvn4qt04ns4nmscf9eqf',
        'bc1p0ru6ym5zwtpvwhp2u8wqm4tjvaavler670wyhrly33fh08ph2qlqmvgjpk',
      ],
      ['3HkzTaFbEMWeJPLyNCNhPyGfZsVLDwdD3G', '36NJG8MkpBmKgVtA6L6W84EJYgakGMFKrF'],
      ['1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA', '1J3J6EvPrv8q6AC3VCjWV45Uf3nssNMRtH'],
    ]);
    await app.close();
  });

  it('is part of the wallets module', () => {
    expect(Reflect.getMetadata('providers', WalletsModule)).toContain(DerivationWarmUp);
  });
});
