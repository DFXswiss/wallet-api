import { Injectable } from '@nestjs/common';
import { WalletFamilies } from '../config/wallet-families';
import { WalletLookups } from '../config/wallet-lookups';

/**
 * ENS forward and reverse lookups. No endpoint reaches another service (docs/architecture-rule.md): these lookups
 * will be answered from `external_lookup`, which the sync service fills (docs/sync-migration-plan.md, step 7b). Until
 * then `walletLookups.ens` can only be `false` (src/config/wallet-lookups.ts), and they answer 403 without any request. The ENS
 * encoding (`ens-codec.ts`, `ens-name.ts`, `keccak.ts`) stays for that step.
 */
@Injectable()
export class EnsService {
  constructor(
    private readonly families: WalletFamilies,
    private readonly lookups: WalletLookups,
  ) {}

  /** 403 `WalletFamilyDisabled` while evm is off, else 403 `LookupDisabled`; nothing is validated or requested. */
  async lookup(): Promise<never> {
    this.families.assertEnabled('evm');
    throw this.lookups.disabled();
  }
}
