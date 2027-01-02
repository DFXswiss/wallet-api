import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { BitcoinModule } from '../bitcoin/bitcoin.module';
import { BitcoinSendService } from '../bitcoin/bitcoin-send.service';
import { WalletConfigModule } from '../config/config.module';
import { parseEnvironment } from '../config/environment';
import { LnurlHostList } from '../config/lnurl-hosts';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletNetworks } from '../config/wallet-networks';
import { HistoryIdModule } from '../dfx-history/history-id.module';
import { EvmPayments } from '../evm/evm-payments';
import { EvmModule } from '../evm/evm.module';
import { LnurlLookupStore } from '../lnurl/lnurl-lookup.store';
import { LnurlModule } from '../lnurl/lnurl.module';
import {
  OpenCryptoPayController,
  OpenCryptoPayLimiter,
  OpenCryptoPayNetworksGuard,
} from './open-crypto-pay.controller';
import { OpenCryptoPayService } from './open-crypto-pay.service';
import { OpenCryptoPayStore } from './open-crypto-pay.store';

/**
 * OpenCryptoPay as a feature of its own (feature `openCryptoPay`, README.md "OpenCryptoPay"): it depends on none of the
 * wallet families by itself, and uses those that can pay a link (`OPEN_CRYPTO_PAY_METHODS`, and the assets of the
 * registry on the EVM networks).
 */
@Module({
  imports: [AuthModule, WalletConfigModule, BitcoinModule, EvmModule, LnurlModule, HistoryIdModule],
  controllers: [OpenCryptoPayController],
  providers: [
    WalletFeatureGuard,
    OpenCryptoPayLimiter,
    OpenCryptoPayNetworksGuard,
    {
      provide: OpenCryptoPayStore,
      useFactory: (dataSource: DataSource) => new OpenCryptoPayStore(dataSource),
      inject: [DataSource],
    },
    {
      provide: OpenCryptoPayService,
      useFactory: (
        store: OpenCryptoPayStore,
        lookups: LnurlLookupStore,
        bitcoin: BitcoinSendService,
        hosts: LnurlHostList,
        networks: WalletNetworks,
        payments: EvmPayments,
        config: ConfigService,
      ) =>
        new OpenCryptoPayService(store, lookups, bitcoin, hosts, networks, undefined, undefined, {
          payments,
          environment: parseEnvironment(config.get('ENVIRONMENT')),
        }),
      inject: [
        OpenCryptoPayStore,
        LnurlLookupStore,
        BitcoinSendService,
        LnurlHostList,
        WalletNetworks,
        EvmPayments,
        ConfigService,
      ],
    },
  ],
})
export class OpenCryptoPayModule {}
