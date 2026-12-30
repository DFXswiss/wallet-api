import { decodeSparkAddress } from '../../src/addresses/spark-address';
import {
  LightningAddressRow,
  SparkLightningAddressService,
  SparkLightningAddressStore,
} from '../../src/spark/spark-lightning-address';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const ROW_ID = '00000000-0000-4000-8000-0000000009a1';
const NAME = '0123456789abcdef';

function service(stored: string | undefined, row: LightningAddressRow | undefined) {
  const spark = { storedSparkAddress: jest.fn(async () => stored) };
  const addresses = { row: jest.fn(async () => row) };
  return {
    spark,
    addresses,
    service: new SparkLightningAddressService(spark, addresses as unknown as SparkLightningAddressStore),
  };
}

function row(status: string, errorCode: string | null = null): LightningAddressRow {
  return { id: ROW_ID, domain: 'example.com', name: NAME, status, errorCode };
}

describe('the Lightning address the device reads (step L1)', () => {
  it('answers pending without an id while the account has no Spark address, and reads no row', async () => {
    const { service: subject, spark, addresses } = service(undefined, row('registered'));
    expect(await subject.read(ACCOUNT)).toEqual({ status: 'pending' });
    expect(spark.storedSparkAddress).toHaveBeenCalledWith(ACCOUNT);
    expect(addresses.row).not.toHaveBeenCalled();
  });

  it('answers pending without an id while the identity of the Spark address has no row of the account', async () => {
    const { service: subject, addresses } = service(VALID_SPARK_ADDRESS, undefined);
    expect(await subject.read(ACCOUNT)).toEqual({ status: 'pending' });
    expect(addresses.row).toHaveBeenCalledWith(ACCOUNT, IDENTITY);
  });

  it('answers a requested row as pending with its id, for the sign request of the job address', async () => {
    expect(await service(VALID_SPARK_ADDRESS, row('requested')).service.read(ACCOUNT)).toEqual({
      status: 'pending',
      id: ROW_ID,
    });
  });

  it('answers a registered row with its address and nothing else', async () => {
    expect(await service(VALID_SPARK_ADDRESS, row('registered')).service.read(ACCOUNT)).toEqual({
      status: 'registered',
      address: `${NAME}@example.com`,
    });
  });

  it('answers a failed row with its code and nothing else', async () => {
    expect(await service(VALID_SPARK_ADDRESS, row('failed', 'name-taken')).service.read(ACCOUNT)).toEqual({
      status: 'failed',
      errorCode: 'name-taken',
    });
  });
});
