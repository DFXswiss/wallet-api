import { spawnSync } from 'child_process';
import { join } from 'path';
import { Test } from '@nestjs/testing';
import { REFUSED } from '../scripts/response-times/refused';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { WalletLookupSwitches, WalletLookups } from '../src/config/wallet-lookups';
import { WalletNetworks } from '../src/config/wallet-networks';
import { EnsController } from '../src/ens/ens.controller';
import { EnsService } from '../src/ens/ens.service';
import { LnurlController } from '../src/lnurl/lnurl.controller';
import { LnurlService } from '../src/lnurl/lnurl.service';
import { allFamiliesOn } from './wallet-families.fixtures';
import { allNetworksOn } from './wallet-networks.fixtures';

// The script that renews docs/response-times.csv has its tests beside it (scripts/response-times/*.test.js, node:test):
// what it reads, what it keeps, the routes it finds in the code and the form of the committed file.
const SCRIPTS = join(__dirname, '..', 'scripts', 'response-times');

describe('scripts/response-times', () => {
  it.each([
    'update.test.js',
    'routes.test.js',
    'touched.test.js',
    'check.test.js',
    'measure.test.js',
    'refused.test.js',
    '../measuring.test.js',
  ])(
    'passes every case of %s',
    (file) => {
      const result = spawnSync(process.execPath, ['--test', join(SCRIPTS, file)], { encoding: 'utf8' });

      expect({ status: result.status, output: result.status ? result.stdout + result.stderr : '' }).toEqual({
        status: 0,
        output: '',
      });
    },
    60_000,
  );

  it('finds exactly one row for every endpoint of the code in docs/response-times.csv', () => {
    const result = spawnSync(process.execPath, [join(SCRIPTS, 'update.js'), '--check'], { encoding: 'utf8' });

    expect({ status: result.status, output: result.status ? result.stdout + result.stderr : '' }).toEqual({
      status: 0,
      output: '',
    });
  }, 60_000);
});

describe('scripts/response-times/refused.js', () => {
  // The next test runs with ENS off, the only position the service accepts. Once it accepts `ens: true`, this test fails:
  // switch ENS on in the next one and remove the two ENS entries from refused.js if they answer.
  it('holds the ENS entries only while the service refuses to start with ENS on', () => {
    const switches = { lnurl: true, ens: true } as unknown as WalletLookupSwitches;
    expect(() => new WalletLookups(switches)).toThrow('walletLookups.ens must be false');
  });

  it('names only endpoints that refuse with all else switched on: remove the entry of one that answers', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EnsController, LnurlController],
      providers: [
        EnsService,
        LnurlService,
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletLookups, useValue: new WalletLookups({ lnurl: true, ens: false }) },
        { provide: WalletNetworks, useValue: allNetworksOn() },
      ],
    }).compile();
    const app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    try {
      const answers: Record<string, unknown> = {};
      for (const endpoint of Object.keys(REFUSED)) {
        const [method, path] = endpoint.replace(/\{\w+\}/g, 'alice@lightning.example').split(' ');
        const response = await fetch(`${await app.getUrl()}${path}`, { method });
        answers[endpoint] = [response.status, ((await response.json()) as { code?: string }).code];
      }
      expect(answers).toEqual(
        Object.fromEntries(Object.keys(REFUSED).map((endpoint) => [endpoint, [403, 'LookupDisabled']])),
      );
    } finally {
      await app.close();
    }
  });
});
