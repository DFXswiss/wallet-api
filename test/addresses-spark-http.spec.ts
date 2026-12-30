import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressFamilyGuard } from '../src/addresses/address-family.guard';
import { AddressesController } from '../src/addresses/addresses.controller';
import { AddressesService } from '../src/addresses/addresses.service';
import { decodeSparkAddress } from '../src/addresses/spark-address';
import { SessionAccountService } from '../src/auth/session-account.service';
import { SessionGuard } from '../src/auth/session.guard';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';
import {
  BECH32_CONST,
  KEY_G,
  KEY_MINUS_G,
  VALID_SPARK_ADDRESS,
  encodeSpark,
  sparkAddress,
  sparkPayload,
} from './spark-address.fixtures';
import { ANY_SPARK_PROOF, acceptingSparkProofs } from './spark-identity-proof.fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';
import { errorBody } from './wallet-error.fixtures';

const ADDRESS_INVALID = errorBody(400, 'AddressInvalid');

// PUT /v1/wallet/addresses with chain `spark` over HTTP while the spark family is on, with the same global
// ValidationPipe and filter as src/main.ts.
describe('PUT /v1/wallet/addresses with chain spark', () => {
  let app: INestApplication;
  let baseUrl: string;
  const accounts = { requireAccountId: jest.fn(async () => 'account') };
  const repository = { findOneBy: jest.fn(async () => null), find: jest.fn(async () => []) };
  const dataSource = {
    transaction: jest.fn(async (work: (manager: unknown) => Promise<unknown>) =>
      work({ create: (_entity: unknown, value: unknown) => value, save: async (value: unknown) => value }),
    ),
  };

  const proofs = acceptingSparkProofs();

  beforeAll(async () => {
    const families = allFamiliesOn();
    const moduleRef = await Test.createTestingModule({
      controllers: [AddressesController],
      providers: [
        { provide: WalletFamilies, useValue: families },
        { provide: WalletNetworks, useValue: allNetworksOn(families) },
        { provide: SessionAccountService, useValue: accounts },
        {
          provide: AddressesService,
          useValue: new AddressesService(
            repository as any,
            dataSource as any,
            families,
            proofs,
            allNetworksOn(families),
          ),
        },
        SessionGuard,
        AddressFamilyGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function put(body: unknown): Promise<Response> {
    return fetch(`${baseUrl}/v1/wallet/addresses`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer valid-session-token' },
      body: JSON.stringify(body),
    });
  }

  it.each([
    ['the identity key G', VALID_SPARK_ADDRESS],
    ['an identity key with odd y', sparkAddress(KEY_MINUS_G)],
  ])('stores a mainnet Spark address of %s with the proof of its identity', async (_case, address) => {
    const response = await put({ chain: 'spark', address, ...ANY_SPARK_PROOF });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ chain: 'spark', address });
    expect(proofs.verify).toHaveBeenCalledWith(
      'account',
      'address',
      (decodeSparkAddress(address) as { identityPublicKey: string }).identityPublicKey,
      ANY_SPARK_PROOF,
    );
    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a short challenge', { challenge: 'ab', signature: ANY_SPARK_PROOF.signature }],
    ['a DER signature', { challenge: ANY_SPARK_PROOF.challenge, signature: `3044${'00'.repeat(68)}` }],
    ['a non-hex signature', { challenge: ANY_SPARK_PROOF.challenge, signature: 'zz'.repeat(64) }],
  ])('leaves a proof with %s to the body validation with 400 BadRequest', async (_case, proof) => {
    const response = await put({ chain: 'spark', address: VALID_SPARK_ADDRESS, ...proof });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ statusCode: 400, code: 'BadRequest' });
    expect(proofs.verify).not.toHaveBeenCalled();
  });

  it.each([
    ['a placeholder', 'sp1example'],
    ['an upper-case address', VALID_SPARK_ADDRESS.toUpperCase()],
    ['a testnet address', encodeSpark(sparkPayload(KEY_G), 'sparkt')],
    ['a regtest address', encodeSpark(sparkPayload(KEY_G), 'sparkrt')],
    ['a legacy sp1 address', encodeSpark(sparkPayload(KEY_G), 'sp')],
    ['an address with invoice fields', encodeSpark([...sparkPayload(KEY_G), 0x12, 0x02, 0x08, 0x01])],
    ['a bech32 checksum', encodeSpark(sparkPayload(KEY_G), 'spark', BECH32_CONST)],
    ['a changed character', `${VALID_SPARK_ADDRESS.slice(0, -1)}${VALID_SPARK_ADDRESS.endsWith('q') ? 'p' : 'q'}`],
    ['an x-only key', encodeSpark([0x0a, 0x20, ...sparkPayload(KEY_G).slice(3)])],
  ])('refuses %s with 400 AddressInvalid before any database access', async (_case, address) => {
    const response = await put({ chain: 'spark', address });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual(ADDRESS_INVALID);
    expect(repository.findOneBy).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing address', { chain: 'spark' }],
    ['an empty address', { chain: 'spark', address: '' }],
    ['a number', { chain: 'spark', address: 42 }],
    ['an address over 512 characters', { chain: 'spark', address: VALID_SPARK_ADDRESS.repeat(8) }],
  ])('leaves %s to the body validation with 400 BadRequest', async (_case, body) => {
    const response = await put(body);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ statusCode: 400, code: 'BadRequest' });
    expect(repository.findOneBy).not.toHaveBeenCalled();
  });
});
