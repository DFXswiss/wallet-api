import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { PasskeyAddress } from '../entities/passkey-address.entity';
import { SparkIdentityProofs } from '../spark/spark-identity-proof';
import { SparkStore } from '../spark/spark.store';
import { AddressFamilyGuard } from './address-family.guard';
import { AddressesController } from './addresses.controller';
import { AddressesService } from './addresses.service';

@Module({
  imports: [TypeOrmModule.forFeature([PasskeyAddress]), AuthModule, WalletConfigModule],
  controllers: [AddressesController],
  providers: [
    AddressesService,
    AddressFamilyGuard,
    // The Spark identity proof of a Spark address: challenges in the database, the check is local cryptography.
    {
      provide: SparkIdentityProofs,
      useFactory: (dataSource: DataSource) => new SparkIdentityProofs(new SparkStore(dataSource)),
      inject: [DataSource],
    },
  ],
})
export class AddressesModule {}
