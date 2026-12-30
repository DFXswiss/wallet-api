import { Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { walletError } from '../common/wallet-error';
import { WalletFamilies, isWalletChainId, isWalletFamily } from '../config/wallet-families';
import { WalletNetworks, chainNetworks } from '../config/wallet-networks';

const LIST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

@Injectable()
export class WalletDataService {
  constructor(
    private readonly families: WalletFamilies,
    private readonly networks: WalletNetworks,
  ) {}

  // Only the chains of a family that is on and one of whose networks is effective (`chainNetworks`, as for
  // `GET /v1/wallet/addresses`); an entry without a known family or address chain id is left out.
  async chains(): Promise<unknown[]> {
    const raw = await readFile(await this.resolveDataFile('chains.json'), 'utf8');
    const chains = JSON.parse(raw) as unknown[];
    return chains.filter((chain) => {
      const entry = chain && typeof chain === 'object' ? (chain as { family?: unknown; id?: unknown }) : {};
      return (
        isWalletFamily(entry.family) &&
        this.families.isEnabled(entry.family) &&
        isWalletChainId(entry.id) &&
        this.networks.anyEffective(chainNetworks(entry.id))
      );
    });
  }

  async list(id: string): Promise<unknown> {
    if (!LIST_ID_PATTERN.test(id)) {
      throw walletError(404, 'WalletListNotFound');
    }
    try {
      const raw = await readFile(await this.resolveDataFile('lists', `${id}.json`), 'utf8');
      return JSON.parse(raw) as unknown;
    } catch {
      throw walletError(404, 'WalletListNotFound');
    }
  }

  private async resolveDataFile(...parts: string[]): Promise<string> {
    const candidates = [join(__dirname, 'data', ...parts), join(process.cwd(), 'src', 'wallet', 'data', ...parts)];
    for (const candidate of candidates) {
      try {
        await readFile(candidate, 'utf8');
        return candidate;
      } catch {
        continue;
      }
    }
    throw walletError(404, 'WalletDataNotFound');
  }
}
