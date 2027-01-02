import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..');
const migrations = [
  'src/migrations/1740000000000-WalletSchema.ts',
  'src/migrations/1795824000000-BitcoinPreparedPayment.ts',
  'src/migrations/1796000000000-PasskeyChallengeClientKey.ts',
  'src/migrations/1797000000000-SyncJobState.ts',
  'src/migrations/1797000100000-BitcoinSync.ts',
  'src/migrations/1798000000000-PriceSync.ts',
  'src/migrations/1798200000000-SparkWallet.ts',
  'src/migrations/1798356420000-PasskeyChallengeSessionKey.ts',
  'src/migrations/1798360000000-SparkIdentityProof.ts',
  'src/migrations/1798450000000-BtcAddressRequest.ts',
  'src/migrations/1798480000000-ProvenAddressOwner.ts',
  'src/migrations/1798490000000-BtcProbeTurn.ts',
  'src/migrations/1798720000000-PasskeyCeremonyBegin.ts',
  'src/migrations/1798730000000-EncryptedSecret.ts',
  'src/migrations/1798740000000-WalletSession.ts',
  'src/migrations/1798741200000-AssetRegistry.ts',
  'src/migrations/1798750000000-PreparedPaymentUnsubmittedIndex.ts',
  'src/migrations/1798800000000-PortfolioHistory.ts',
  'src/migrations/1798810000000-PasswordWallet.ts',
  'src/migrations/1798950000000-DfxHistory.ts',
  'src/migrations/1799000000000-UltraMultisig.ts',
  'src/migrations/1799010000000-WalletManagement.ts',
  'src/migrations/1799100000000-FiatBalance.ts',
  'src/migrations/1799110000000-PriceTick.ts',
  'src/migrations/1799120000000-PortfolioFiatHolding.ts',
  'src/migrations/1799130000000-HistoryPayoutKind.ts',
  'src/migrations/1799140000000-SessionReloadSecret.ts',
  'src/migrations/1799170000000-WalletSettingsNames.ts',
  'src/migrations/1799172400000-OpaqueHistoryId.ts',
  'src/migrations/1799380000000-SparkSendRenew.ts',
  'src/migrations/1799390000000-SparkSendSignContext.ts',
  'src/migrations/1799460000000-PriceQuoteSimulated.ts',
  'src/migrations/1799470000000-DeviceAccounts.ts',
  'src/migrations/1799480000000-WatchedAddressLookup.ts',
  'src/migrations/1799490000000-AssetIdentity.ts',
  'src/migrations/1799492160000-WalletContacts.ts',
  'src/migrations/1799512000000-DfxSwap.ts',
  'src/migrations/1799512100000-DfxSwapIndexes.ts',
  'src/migrations/1799520000000-EvmAssets.ts',
  'src/migrations/1799531400000-EvmChain.ts',
  'src/migrations/1799535000000-AssetPrice.ts',
  'src/migrations/1799541600000-EvmAccounts.ts',
  'src/migrations/1799548800000-EvmReceive.ts',
  'src/migrations/1799552160000-OpenCryptoPay.ts',
  'src/migrations/1799553700000-DeuroFrankencoinState.ts',
  'src/migrations/1799555000000-DeuroFrankencoinReload.ts',
  'src/migrations/1799555100000-WaystoneAsset.ts',
  'src/migrations/1799556360000-OpenCryptoPaySend.ts',
  'src/migrations/1799557300000-EvmLiveHeads.ts',
  'src/migrations/1799561200000-DeuroFrankencoinAccount.ts',
  'src/migrations/1799561300000-ContactLiveEvents.ts',
  'src/migrations/1799561500000-AssetReload.ts',
  'src/migrations/1799561600000-BalanceReload.ts',
  'src/migrations/1799562000000-DeuroFrankencoinReloadTime.ts',
  'src/migrations/1799573280000-SparkSendWait.ts',
  'src/migrations/1799573500000-DeuroFrankencoinBounds.ts',
  'src/migrations/1799577000000-DeuroFrankencoinReloadId.ts',
  'src/migrations/1799578200000-DeviceAccountIndexes.ts',
  'src/migrations/1799580060000-EvmPayments.ts',
  'src/migrations/1799580120000-EvmSend.ts',
  'src/migrations/1799580180000-AddressTransactionHeight.ts',
  'src/migrations/1799581500000-WaystonePortfolio.ts',
];
const files = [
  ...migrations,
  'src/entities/wallet-account.entity.ts',
  'src/entities/passkey-credential.entity.ts',
  'src/entities/passkey-challenge.entity.ts',
  'src/entities/passkey-address.entity.ts',
  'src/entities/passkey-diagnostic.entity.ts',
  'src/entities/bitcoin-prepared-payment.entity.ts',
];

describe('wallet schema safety', () => {
  it('has no unsupported contact or user id columns', () => {
    const forbiddenContact = ['e', 'mail'].join('');
    const forbiddenUserId = ['user', '_id'].join('');
    const forbiddenCamelUserId = ['user', 'Id'].join('');
    for (const file of files) {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source.toLowerCase()).not.toContain(forbiddenContact.toLowerCase());
      expect(source).not.toContain(forbiddenUserId);
      expect(source).not.toContain(forbiddenCamelUserId);
    }
  });

  it('names the WebAuthn handle column user_handle', () => {
    const source = readFileSync(join(root, 'src/migrations/1740000000000-WalletSchema.ts'), 'utf8');
    expect(source).toContain('"user_handle" text NOT NULL');
    expect(source).toContain('"session_valid_after" timestamptz NULL');
    expect(source).toContain('"IDX_passkey_diagnostic_created"');
  });

  it('creates all service-owned tables', () => {
    const source = migrations.map((file) => readFileSync(join(root, file), 'utf8')).join('\n');
    for (const table of [
      'wallet_account',
      'passkey_credential',
      'passkey_challenge',
      'passkey_address',
      'passkey_diagnostic',
      'bitcoin_prepared_payment',
      'sync_job_state',
      'btc_chain_tip',
      'btc_fee_estimate',
      'btc_block',
      'btc_wallet_descriptor',
      'btc_watched_address',
      'btc_transaction',
      'btc_address_transaction',
      'btc_utxo',
      'btc_address_request',
      'btc_address_owner',
      'btc_probe_turn',
      'price_quote',
      'price_point',
      'price_tick',
      'price_source',
      'price_contract_quote',
      'price_request_day',
      'price_source_request',
      'spark_session',
      'spark_wallet_state',
      'spark_sign_request',
      'spark_payment',
      'spark_receive_request',
      'spark_send_request',
      'spark_identity_challenge',
      'encrypted_secret',
      'encrypted_secret_slot',
      'passkey_ceremony_begin',
      'wallet_session',
      'wallet_network',
      'wallet_asset',
      'wallet_asset_identity',
      'wallet_registry_state',
      'portfolio_account',
      'portfolio_holding',
      'portfolio_point',
      'portfolio_total_point',
      'account_wallet',
      'account_wallet_address',
      'account_wallet_binding',
      'account_key_address',
      'account_gap_work',
      'address_request_work',
      'key_release_work',
      'key_proof_challenge',
      'dfx_link',
      'fiat_sync_state',
      'fiat_balance',
      'fiat_balance_movement',
      'wallet_account_setting',
      'wallet_history_id',
      'wallet_contact',
      'wallet_contact_address',
      'dfx_swap_asset',
      'dfx_swap_asset_state',
      'wallet_history_swap_entry',
      'evm_chain_head',
      'evm_block',
      'evm_fee',
      'evm_account_address',
      'evm_address',
      'evm_balance',
      'evm_transaction',
      'evm_transfer',
      'frankencoin_state',
      'deuro_savings_state',
      'deuro_frankencoin_reload',
      'deuro_frankencoin_account',
      'deuro_savings_account',
      'asset_reload',
      'evm_prepared_payment',
      'evm_outgoing_transaction',
      'balance_reload',
      'waystone_balance_change',
      'waystone_address_read',
      'waystone_portfolio_mark',
    ]) {
      expect(source).toContain(`CREATE TABLE "${table}"`);
    }
  });
});
