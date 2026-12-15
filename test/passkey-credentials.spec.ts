import { PasskeyService } from '../src/passkey/passkey.service';
import { allFeaturesOn } from './wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-00000000a001';

type Row = { credentialId: string; revokedAt: Date | null; createdAt: Date };

// GET /v1/wallet/credentials (PasskeyService.listCredentials): `lastActive` marks the only active passkey of the
// account (M-05), so the app shows its warning from this answer and does not count the list itself.
function serviceWith(rows: Row[]) {
  const find = jest.fn(async () =>
    rows.map((row) => ({ ...row, backupEligible: true, backedUp: false, walletAccountId: ACCOUNT })),
  );
  const service = new PasskeyService(
    { find } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    allFeaturesOn(),
  );
  return { service, find };
}

const NEWER = new Date('2026-12-09T10:00:00.000Z');
const OLDER = new Date('2026-12-01T10:00:00.000Z');
const REVOKED = new Date('2026-12-05T10:00:00.000Z');

describe('the credential list', () => {
  it('marks the only active passkey as the last active one, also next to revoked ones', async () => {
    const { service, find } = serviceWith([
      { credentialId: 'new', revokedAt: null, createdAt: NEWER },
      { credentialId: 'old', revokedAt: REVOKED, createdAt: OLDER },
    ]);

    await expect(service.listCredentials(ACCOUNT)).resolves.toEqual([
      {
        id: 'new',
        backupEligible: true,
        backedUp: false,
        revokedAt: null,
        createdAt: NEWER.toISOString(),
        lastActive: true,
      },
      {
        id: 'old',
        backupEligible: true,
        backedUp: false,
        revokedAt: REVOKED.toISOString(),
        createdAt: OLDER.toISOString(),
        lastActive: false,
      },
    ]);
    expect(find).toHaveBeenCalledWith({ where: { walletAccountId: ACCOUNT }, order: { createdAt: 'DESC' } });
  });

  it('marks no passkey while two are active', async () => {
    const { service } = serviceWith([
      { credentialId: 'new', revokedAt: null, createdAt: NEWER },
      { credentialId: 'old', revokedAt: null, createdAt: OLDER },
    ]);

    const rows = await service.listCredentials(ACCOUNT);
    expect(rows.map((row) => [row.id, row.lastActive])).toEqual([
      ['new', false],
      ['old', false],
    ]);
  });

  it('marks no passkey when every passkey is revoked', async () => {
    const { service } = serviceWith([{ credentialId: 'old', revokedAt: REVOKED, createdAt: OLDER }]);

    const rows = await service.listCredentials(ACCOUNT);
    expect(rows.map((row) => [row.id, row.lastActive])).toEqual([['old', false]]);
  });
});
