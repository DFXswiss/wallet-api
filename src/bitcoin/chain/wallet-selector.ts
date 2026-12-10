import { walletError } from '../../common/wallet-error';
import { PASSKEY_WALLET, WalletSelector } from './chain.store';
import { DESCRIPTOR_SCRIPT_TYPES, DescriptorScriptType } from './wallet-descriptor';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * An optional imported-seed id (M-03 part B): absent is the passkey wallet (null); anything but a lower-case UUID
 * answers 400 `ImportIdInvalid`.
 */
export function parseImportId(raw: unknown): string | null {
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw)) {
    throw walletError(400, 'ImportIdInvalid');
  }
  return raw;
}

/**
 * The wallet a read route answers: without `importId` the passkey wallet ({@link PASSKEY_WALLET}), else that imported
 * seed or wallet of `account_wallet` (README, "Wallets"); `scriptType` (`wpkh`, `tr`, `sh-wpkh`, `pkh`) narrows it to
 * the descriptor or the addresses of that type and needs `importId`. 400 `ImportIdInvalid`, 400
 * `WalletSelectorInvalid`.
 */
export function parseWalletSelector(request: { importId?: unknown; scriptType?: unknown }): WalletSelector {
  const importId = parseImportId(request.importId);
  if (request.scriptType === undefined) {
    return importId === null ? PASSKEY_WALLET : { importId };
  }
  if (
    importId === null ||
    typeof request.scriptType !== 'string' ||
    !DESCRIPTOR_SCRIPT_TYPES.includes(request.scriptType as DescriptorScriptType)
  ) {
    throw walletError(400, 'WalletSelectorInvalid');
  }
  return { importId, scriptType: request.scriptType as DescriptorScriptType };
}
