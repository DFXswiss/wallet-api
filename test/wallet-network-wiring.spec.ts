import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AddressesController } from '../src/addresses/addresses.controller';
import { SessionController } from '../src/auth/session.controller';
import { BitcoinBalanceHistoryController } from '../src/bitcoin/bitcoin-balance-history.controller';
import { BitcoinCancelController } from '../src/bitcoin/bitcoin-cancel.controller';
import { BitcoinFamilyGuard } from '../src/bitcoin/bitcoin-family.guard';
import { BitcoinSendController } from '../src/bitcoin/bitcoin-send.controller';
import { BitcoinSpeedUpController } from '../src/bitcoin/bitcoin-speed-up.controller';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { BitcoinReceiptController } from '../src/bitcoin/receipt/bitcoin-receipt.controller';
import { TransactionConfirmationController } from '../src/bitcoin/transaction-confirmation.controller';
import { UltraController } from '../src/bitcoin/ultra/ultra.controller';
import { WalletConfigController } from '../src/config/wallet-config.controller';
import { WalletNetworkGuard } from '../src/config/wallet-network.guard';
import { ContactsController } from '../src/contacts/contacts.controller';
import { DeuroFrankencoinController } from '../src/deuro-frankencoin/deuro-frankencoin.controller';
import { DfxProofController } from '../src/dfx-proof/dfx-proof.controller';
import { EmailLoginController } from '../src/email-login/email-login.controller';
import { ImportedSeedController } from '../src/encrypted-secret/imported-seed.controller';
import { WalletSeedController } from '../src/encrypted-secret/wallet-seed.controller';
import { EnsController } from '../src/ens/ens.controller';
import { LnurlController } from '../src/lnurl/lnurl.controller';
import { PasskeyController } from '../src/passkey/passkey.controller';
import { ProxyController } from '../src/proxy/proxy.controller';
import { SessionReloadController } from '../src/session-reload/session-reload.controller';
import { SparkLightningAddressController } from '../src/spark/spark-lightning-address.controller';
import { SparkController } from '../src/spark/spark.controller';
import { WalletsNetworkGuard } from '../src/wallets/wallets-network.guard';
import { WalletsController } from '../src/wallets/wallets.controller';
import { WaystoneLiveController } from '../src/waystone/live/live.controller';
import { WaystoneRegtestController } from '../src/waystone/waystone-regtest.controller';

type Controller = abstract new (...args: never[]) => unknown;

// Every guard of a controller and of each of its routes.
function guardsOf(controller: Controller): unknown[] {
  const prototype = controller.prototype as Record<string, unknown>;
  const routes = Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== 'constructor' && typeof prototype[name] === 'function')
    .map((name) => prototype[name] as object);
  return [controller, ...routes].flatMap((target) => (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[]) ?? []);
}

const NETWORK_GUARDS = [WalletNetworkGuard, BitcoinFamilyGuard, WalletsNetworkGuard];

// The switches of README.md, "Wallet networks", are wired where they belong and nowhere else.
describe('wiring of the network switches', () => {
  // Sign-in, registration, sessions, recovery and the seeds belong to no network: no switch may lock a user out.
  it.each<[string, Controller]>([
    ['PasskeyController', PasskeyController],
    ['SessionController', SessionController],
    ['SessionReloadController', SessionReloadController],
    ['EmailLoginController', EmailLoginController],
    ['WalletSeedController', WalletSeedController],
    ['ImportedSeedController', ImportedSeedController],
    ['WalletConfigController', WalletConfigController],
    // The contact book lists every contact and says of each address whether its network is on.
    ['ContactsController', ContactsController],
    // The statement for the DFX login says whose an address is, not what a network may do.
    ['DfxProofController', DfxProofController],
  ])('leaves %s to no network', (_name, controller) => {
    expect(guardsOf(controller).filter((guard) => NETWORK_GUARDS.includes(guard as never))).toEqual([]);
  });

  it.each<[string, Controller, unknown]>([
    ['BitcoinController', BitcoinController, BitcoinFamilyGuard],
    ['BitcoinSendController', BitcoinSendController, BitcoinFamilyGuard],
    ['BitcoinBalanceHistoryController', BitcoinBalanceHistoryController, BitcoinFamilyGuard],
    ['BitcoinCancelController', BitcoinCancelController, BitcoinFamilyGuard],
    ['BitcoinSpeedUpController', BitcoinSpeedUpController, BitcoinFamilyGuard],
    ['BitcoinReceiptController', BitcoinReceiptController, BitcoinFamilyGuard],
    ['TransactionConfirmationController', TransactionConfirmationController, BitcoinFamilyGuard],
    ['UltraController', UltraController, BitcoinFamilyGuard],
    ['ProxyController', ProxyController, BitcoinFamilyGuard],
    ['SparkController', SparkController, WalletNetworkGuard],
    ['SparkLightningAddressController', SparkLightningAddressController, WalletNetworkGuard],
    ['LnurlController', LnurlController, WalletNetworkGuard],
    ['EnsController', EnsController, WalletNetworkGuard],
    ['DeuroFrankencoinController', DeuroFrankencoinController, WalletNetworkGuard],
    ['WaystoneRegtestController', WaystoneRegtestController, WalletNetworkGuard],
    ['WaystoneLiveController', WaystoneLiveController, WalletNetworkGuard],
    ['WalletsController', WalletsController, WalletsNetworkGuard],
  ])('guards %s by its network', (_name, controller, guard) => {
    expect(guardsOf(controller)).toContain(guard);
  });

  it('checks an address by its network in PUT /v1/wallet/addresses only', () => {
    expect(guardsOf(AddressesController).map((guard) => (guard as { name: string }).name)).toContain(
      'AddressFamilyGuard',
    );
  });
});
