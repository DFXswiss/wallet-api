import { readFileSync } from 'fs';
import { join } from 'path';
import { WALLET_FAMILIES } from '../src/config/wallet-families';
import { WALLET_FEATURES, WALLET_FEATURE_SIGNALS } from '../src/config/wallet-features';
import { WALLET_NETWORKS } from '../src/config/wallet-networks';

// README.md, "Wallet families": the example answer of `GET /v1/wallet/config` claims that every family, every feature
// switch, every constant signal and every network is present. It must list exactly those the route answers.
function configExample(): {
  families: Record<string, boolean>;
  features: Record<string, boolean>;
  networks: Record<string, boolean>;
} {
  const readme = readFileSync(join(__dirname, '..', 'README.md'), 'utf8');
  const section = readme.slice(readme.indexOf('### Wallet families'));
  const match = /```json\n([\s\S]*?)\n```/.exec(section);
  if (!match) throw new Error('README.md, "Wallet families": no JSON example of GET /v1/wallet/config');
  return JSON.parse(match[1]);
}

describe('README example of GET /v1/wallet/config', () => {
  it('lists every family', () => {
    expect(Object.keys(configExample().families).sort()).toEqual([...WALLET_FAMILIES].sort());
  });

  it('lists every feature switch and every constant signal, each signal true', () => {
    const { features } = configExample();
    expect(Object.keys(features).sort()).toEqual([...WALLET_FEATURES, ...Object.keys(WALLET_FEATURE_SIGNALS)].sort());
    expect(features).toMatchObject(WALLET_FEATURE_SIGNALS);
  });

  it('lists every network', () => {
    expect(Object.keys(configExample().networks).sort()).toEqual([...WALLET_NETWORKS].sort());
  });
});
