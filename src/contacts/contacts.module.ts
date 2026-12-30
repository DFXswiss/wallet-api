import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletSettingsModule } from '../wallet-settings/wallet-settings.module';
import { ContactAddresses } from './contact-addresses';
import { ContactsController } from './contacts.controller';
import { ContactsLimiter } from './contacts.limiter';
import { ContactsService } from './contacts.service';
import { ContactsStore } from './contacts.store';

/**
 * The contact book of a wallet account (README.md, "Contacts"). The routes read and write only the tables
 * `wallet_contact` and `wallet_contact_address` of this service and read the account's network mode
 * (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule, WalletSettingsModule],
  controllers: [ContactsController],
  providers: [ContactsService, ContactsStore, ContactAddresses, ContactsLimiter],
})
export class ContactsModule {}
