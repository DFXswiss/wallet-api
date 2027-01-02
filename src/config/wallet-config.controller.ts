import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import {
  EMAIL_LOOKUP_SECRET_VARIABLE,
  EMAIL_VERIFIER_SECRET_VARIABLE,
  readEmailLoginSecrets,
} from './email-login-secrets';
import { WalletConfigResponse, WalletFamilies } from './wallet-families';
import { WALLET_FEATURE_SIGNALS, WalletFeature, WalletFeatures, effectiveWalletFeatures } from './wallet-features';
import { WalletNetwork, WalletNetworks } from './wallet-networks';

class WalletFamiliesDto {
  @ApiProperty({ description: 'Bitcoin on-chain', example: true })
  bitcoin: boolean;

  @ApiProperty({ description: 'Spark and Lightning', example: false })
  spark: boolean;

  @ApiProperty({ description: 'EVM chains', example: false })
  evm: boolean;
}

class WalletFeaturesDto {
  @ApiProperty({ description: 'Central registry of networks and assets (GET /v1/wallet/assets)', example: false })
  assetList: boolean;

  @ApiProperty({
    description:
      'Cancel an unconfirmed outgoing Bitcoin payment (POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/cancel)',
    example: false,
  })
  bitcoinCancel: boolean;

  @ApiProperty({
    description:
      'Speed up an unconfirmed Bitcoin transaction (POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/speed-up and ' +
      '.../incoming/:txid/speed-up)',
    example: false,
  })
  bitcoinSpeedUp: boolean;

  @ApiProperty({
    description:
      'PDF receipt of a history entry and the CoinTracking export (/v1/wallet/history/:id/receipt, /v1/wallet/history/export/cointracking)',
    example: false,
  })
  businessReceipts: boolean;

  @ApiProperty({
    description: 'PDF receipt of a chain transaction (GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt)',
    example: false,
  })
  chainReceipts: boolean;

  @ApiProperty({
    enum: [true],
    description:
      'Contact book of the account (/v1/wallet/contacts). A signal, not a switch: always true on a service that has the ' +
      'routes, and absent on an older one',
    example: true,
  })
  contacts: true;

  @ApiProperty({
    enum: [true],
    description:
      'Every change of the contact book is sent as the kind `contacts` of GET /v1/wallet/events. A signal, not a ' +
      'switch: always true on a service that sends it, and absent on an older one',
    example: true,
  })
  contactEvents: true;

  @ApiProperty({
    description:
      'Bounds of a custom fee rate (custom of GET /v1/wallet/bitcoin/:blockchain/fees) and their check in prepare',
    example: false,
  })
  customFeeRate: boolean;

  @ApiProperty({
    description:
      'Native exchange of ZCHF, FPS and WFPS and dEURO savings on Ethereum mainnet. The effective state: true only ' +
      'while its switch and the wallet family evm are on',
    example: false,
  })
  dEUROFrankencoin: boolean;

  @ApiProperty({
    description: 'What a scanned or pasted destination is and which family pays it (POST /v1/wallet/destination)',
    example: false,
  })
  destinationCheck: boolean;

  @ApiProperty({
    description: 'DFX account link and merged history (/v1/wallet/dfx-link, /v1/wallet/history)',
    example: false,
  })
  dfxHistory: boolean;

  @ApiProperty({
    description: 'Swap of one asset of the wallet into another through DFX: the swap page of the app',
    example: false,
  })
  dfxSwap: boolean;

  @ApiProperty({
    description:
      'E-mail and password login of a password wallet account (/v1/wallet/email/*). The effective state: true only ' +
      'while the routes work, its switch and passwordWallet on and the two secrets of the e-mail login set',
    example: false,
  })
  emailPasswordLogin: boolean;

  @ApiProperty({ description: 'EUR and CHF balances of the linked DFX account (GET /v1/wallet/fiat)', example: false })
  fiatBalances: boolean;

  @ApiProperty({
    description: 'Fiat values of sats and of a prepared payment (GET /v1/wallet/prices/btc/value, fiat of prepare)',
    example: false,
  })
  fiatValues: boolean;

  @ApiProperty({ description: 'BIP-32 derivation for a hardware wallet (bip32Derivation of prepare)', example: false })
  hardwareWallets: boolean;

  @ApiProperty({
    description: 'Revocation of the last active passkey needs confirmLast true (POST /v1/wallet/revoke/finish)',
    example: false,
  })
  lastPasskeyConfirmation: boolean;

  @ApiProperty({
    description: "The wallet's own Lightning address (GET /v1/wallet/spark/lightning-address); needs the spark family",
    example: false,
  })
  lightningAddress: boolean;

  @ApiProperty({
    description: 'Live account events as Server-Sent Events (GET /v1/wallet/events)',
    example: false,
  })
  liveUpdates: boolean;

  @ApiProperty({
    description:
      'Next-block fee rate (nextBlock of GET /v1/wallet/bitcoin/:blockchain/fees) and, with customFeeRate, the ' +
      'custom fee bound up to 1000 sat/vB',
    example: false,
  })
  nextBlockFee: boolean;

  @ApiProperty({
    description:
      'Random history entry ids that do not reveal the txid (GET /v1/wallet/history[/:id]) and historyId of the Bitcoin rows',
    example: false,
  })
  opaqueHistoryIds: boolean;

  @ApiProperty({
    description:
      'Pay an OpenCryptoPay link of DFX (/v1/wallet/open-crypto-pay, its lookup in /v1/wallet/lnurl/lookups and its answer of POST /v1/wallet/destination)',
    example: false,
  })
  openCryptoPay: boolean;

  @ApiProperty({ description: 'Wallet seed of a passkey without PRF under a personal password', example: false })
  passwordWallet: boolean;

  @ApiProperty({
    description: 'Pre-computed portfolio value and its history (GET /v1/wallet/portfolio[/history])',
    example: false,
  })
  portfolioHistory: boolean;

  @ApiProperty({
    description:
      'Per-session secret for keeping the DFX Web Wallet over a page reload (POST /v1/wallet/session/reload-secret)',
    example: false,
  })
  sessionReloadSecret: boolean;

  @ApiProperty({
    enum: [true],
    description:
      'Refresh of the Spark wallet (POST /v1/wallet/spark/refresh), with refresh and wallet.incoming of the Spark state ' +
      'and the live event kind spark. A signal, not a switch: always true on a service that has them, and absent on an ' +
      'older one; the route itself needs the wallet family spark',
    example: true,
  })
  sparkRefresh: true;

  @ApiProperty({
    description:
      'Passkey ceremony bound to one prepared payment (POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin), required by POST submit',
    example: false,
  })
  transactionPasskeyConfirmation: boolean;

  @ApiProperty({ description: 'DFX Ultra 2-of-3 multisig account (/v1/wallet/ultra/:blockchain/*)', example: false })
  ultra: boolean;

  @ApiProperty({
    description: 'Wallet list, watch-only and private-key wallets of the account (/v1/wallet/wallets)',
    example: false,
  })
  walletManagement: boolean;

  @ApiProperty({
    description:
      'Names of watch-only wallets stored by this service (POST /v1/wallet/wallets/:id/name, name of the wallet list)',
    example: false,
  })
  walletNames: boolean;

  @ApiProperty({
    description: 'Settings of the account, its display currency (GET and POST /v1/wallet/settings)',
    example: false,
  })
  walletSettings: boolean;

  @ApiProperty({
    description:
      'Regtest-only P2MR experiment with the rules of the waystone.info standard: the prepare and verify routes and the live ' +
      'regtest path (POST /v1/wallet/waystone/regtest/live/*, GET .../live/account), which mines only on the isolated ' +
      'regtest node and else reaches only the shared regtest test network, never one with real value',
    example: false,
  })
  waystoneRegtest: boolean;

  @ApiProperty({
    description:
      'Once-only 10000 sat welcome grant of the shared Waystone test network to the stable live address of every ' +
      'account (stableAddress of POST /v1/wallet/waystone/regtest/live/address), paid by the sync service from an ' +
      'operator test reserve; test coins without value',
    example: false,
  })
  waystoneWelcomeGrant: boolean;
}

const NETWORK_DESCRIPTION =
  'Effective: true only while the switch of the network is on and its family, the environment and its feature allow ' +
  'it. Anything but true grants no access to the network.';

class WalletNetworksDto {
  @ApiProperty({ description: `Bitcoin mainnet. ${NETWORK_DESCRIPTION}`, example: true })
  Bitcoin: boolean;

  @ApiProperty({ description: `Bitcoin Mutinynet (signet). ${NETWORK_DESCRIPTION}`, example: false })
  BitcoinMutinynet: boolean;

  @ApiProperty({ description: `Bitcoin testnet4. ${NETWORK_DESCRIPTION}`, example: false })
  BitcoinTestnet4: boolean;

  @ApiProperty({ description: `Bitcoin regtest. ${NETWORK_DESCRIPTION}`, example: false })
  BitcoinRegtest: boolean;

  @ApiProperty({ description: `Spark transfers (family spark). ${NETWORK_DESCRIPTION}`, example: false })
  Spark: boolean;

  @ApiProperty({ description: `Lightning, paid through Spark (family spark). ${NETWORK_DESCRIPTION}`, example: false })
  Lightning: boolean;

  @ApiProperty({ description: `Ethereum (family evm). ${NETWORK_DESCRIPTION}`, example: false })
  Ethereum: boolean;

  @ApiProperty({ description: `BNB Smart Chain (family evm). ${NETWORK_DESCRIPTION}`, example: false })
  BinanceSmartChain: boolean;

  @ApiProperty({ description: `Polygon (family evm). ${NETWORK_DESCRIPTION}`, example: false })
  Polygon: boolean;

  @ApiProperty({ description: `Arbitrum One (family evm). ${NETWORK_DESCRIPTION}`, example: false })
  Arbitrum: boolean;

  @ApiProperty({ description: `OP Mainnet (family evm). ${NETWORK_DESCRIPTION}`, example: false })
  Optimism: boolean;

  @ApiProperty({ description: `Base (family evm). ${NETWORK_DESCRIPTION}`, example: false })
  Base: boolean;

  @ApiProperty({
    description: `The chain of the Waystone regtest experiment, not BitcoinRegtest (feature waystoneRegtest). ${NETWORK_DESCRIPTION}`,
    example: false,
  })
  Waystone: boolean;
}

export type WalletConfigAnswer = WalletConfigResponse & {
  features: Record<WalletFeature, boolean> & typeof WALLET_FEATURE_SIGNALS;
  networks: Record<WalletNetwork, boolean>;
};

class WalletConfigDto implements WalletConfigAnswer {
  @ApiProperty({ type: WalletFamiliesDto })
  families: WalletFamiliesDto;

  @ApiProperty({ type: WalletFeaturesDto })
  features: WalletFeaturesDto;

  @ApiProperty({
    type: WalletNetworksDto,
    description:
      'Every network of the wallet by its exact id, each with its effective state, always all of them. The backend ' +
      'alone decides; a client offers a network only while it is true here.',
  })
  networks: WalletNetworksDto;
}

@ApiTags('config')
@Controller('wallet/config')
export class WalletConfigController {
  /** Whether the two secrets of the e-mail login are set (boot has refused a malformed pair already). */
  private readonly emailLoginConfigured: boolean;

  constructor(
    private readonly families: WalletFamilies,
    private readonly features: WalletFeatures,
    config: ConfigService,
    private readonly networks: WalletNetworks,
  ) {
    this.emailLoginConfigured =
      readEmailLoginSecrets({
        [EMAIL_LOOKUP_SECRET_VARIABLE]: config.get<string>(EMAIL_LOOKUP_SECRET_VARIABLE),
        [EMAIL_VERIFIER_SECRET_VARIABLE]: config.get<string>(EMAIL_VERIFIER_SECRET_VARIABLE),
        WALLET_SESSION_SECRET: config.get<string>('WALLET_SESSION_SECRET'),
      }) !== undefined;
  }

  // Public: the app shows exactly the families, features and networks that are true here. Each feature is its effective
  // state (`effectiveWalletFeatures`): `emailPasswordLogin` only while its routes work, `dEUROFrankencoin` only while the
  // family `evm` is on; the constant signals (`WALLET_FEATURE_SIGNALS`) stand beside them. Each network is its effective
  // state (`WalletNetworks`), the one policy the routes and `GET /v1/wallet/assets` follow as well.
  @Get()
  @ApiOkResponse({ type: WalletConfigDto })
  get(): WalletConfigAnswer {
    const { families } = this.families.toResponse();
    return {
      families,
      features: effectiveWalletFeatures(this.features.toResponse(), this.emailLoginConfigured, families),
      networks: this.networks.toResponse(),
    };
  }
}
