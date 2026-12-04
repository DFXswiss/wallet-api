import { HttpException } from '@nestjs/common';
import {
  SparkIdentityChallengeStore,
  SparkIdentityProofs,
  sparkIdentityProofMessage,
  verifySparkIdentitySignature,
} from '../../src/spark/spark-identity-proof';
import { isOpenIdentityConflict } from '../../src/spark/spark.store';
import { KEY_2G, KEY_G } from '../spark-address.fixtures';
import { SDK_SIGNER_VECTOR, signSparkMessage } from '../spark-identity-proof.fixtures';

describe('Spark identity signature', () => {
  it("accepts a signature of the SDK's own Spark signer (signMessage)", () => {
    const { identityPublicKey, message, signature } = SDK_SIGNER_VECTOR;
    expect(verifySparkIdentitySignature(identityPublicKey, message, signature)).toBe(true);
    expect(verifySparkIdentitySignature(identityPublicKey, `${message}!`, signature)).toBe(false);
  });

  it('accepts the signature of the key and nothing else', () => {
    const message = sparkIdentityProofMessage({
      purpose: 'address',
      accountId: 'account',
      identityPublicKey: KEY_G,
      challenge: '00'.repeat(32),
    });
    const signature = signSparkMessage(1n, message);
    expect(verifySparkIdentitySignature(KEY_G, message, signature)).toBe(true);
    expect(verifySparkIdentitySignature(KEY_2G, message, signature)).toBe(false);
    expect(verifySparkIdentitySignature(KEY_G, message, signSparkMessage(2n, message))).toBe(false);
  });

  it.each([
    ['an upper-case key', KEY_G.toUpperCase(), 'ab'.repeat(64)],
    ['an uncompressed key', `04${KEY_G.slice(2)}${KEY_G.slice(2)}`, 'ab'.repeat(64)],
    ['a DER signature', KEY_G, `3044${'00'.repeat(68)}`],
    ['an upper-case signature', KEY_G, 'AB'.repeat(64)],
    ['an x that is not on the curve', `02${'ff'.repeat(32)}`, 'ab'.repeat(64)],
  ])('refuses %s without throwing', (_label, key, signature) => {
    expect(verifySparkIdentitySignature(key, 'message', signature)).toBe(false);
  });
});

describe('SparkIdentityProofs', () => {
  const store = () => ({
    issueIdentityChallenge: jest.fn(),
    takeIdentityChallenge: jest.fn(async (..._args: unknown[]) => true),
  });

  async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(HttpException);
    return (error as HttpException).getResponse();
  }

  it.each([
    ['without a challenge', { signature: 'ab'.repeat(64) }],
    ['without a signature', { challenge: 'ab'.repeat(32) }],
  ])('needs a proof: refuses one %s before any database access', async (_label, proof) => {
    const challenges = store();
    await expect(
      refusal(
        new SparkIdentityProofs(challenges as unknown as SparkIdentityChallengeStore).verify(
          'a',
          'session',
          KEY_G,
          proof,
        ),
      ),
    ).resolves.toEqual({
      statusCode: 400,
      code: 'SparkIdentityProofRequired',
      message: 'SparkIdentityProofRequired',
    });
    expect(challenges.takeIdentityChallenge).not.toHaveBeenCalled();
  });

  it('takes the challenge before it checks the signature', async () => {
    const challenges = store();
    challenges.takeIdentityChallenge.mockResolvedValueOnce(false);
    const proofs = new SparkIdentityProofs(challenges as unknown as SparkIdentityChallengeStore);
    const proof = { challenge: 'AB'.repeat(32), signature: 'ab'.repeat(64) };
    await expect(refusal(proofs.verify('a', 'address', KEY_G.toUpperCase(), proof))).resolves.toMatchObject({
      statusCode: 403,
      code: 'SparkIdentityProofInvalid',
    });
    expect(challenges.takeIdentityChallenge).toHaveBeenCalledWith('a', 'address', KEY_G, 'ab'.repeat(32));
  });
});

describe('isOpenIdentityConflict', () => {
  it('knows only the unique violation of the open-identity index', () => {
    expect(isOpenIdentityConflict({ code: '23505', constraint: 'UQ_spark_session_open_identity' })).toBe(true);
    expect(isOpenIdentityConflict({ code: '23505', constraint: 'spark_session_pkey' })).toBe(false);
    expect(isOpenIdentityConflict({ code: '23503', constraint: 'UQ_spark_session_open_identity' })).toBe(false);
    expect(isOpenIdentityConflict(null)).toBe(false);
  });
});
