import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { WalletFamilies, chainFamily } from '../config/wallet-families';
import { WalletNetworks, addressNetworks } from '../config/wallet-networks';
import { PasskeyAddress } from '../entities/passkey-address.entity';
import { readEvmAddress } from '../evm/evm-address';
import { registerEvmAddress } from '../evm/evm-address-requests';
import { SparkIdentityProofs } from '../spark/spark-identity-proof';
import { UpsertAddressDto } from './addresses.dto';
import { assertSparkAddress, decodeSparkAddress } from './spark-address';

@Injectable()
export class AddressesService {
  constructor(
    @InjectRepository(PasskeyAddress)
    private readonly addresses: Repository<PasskeyAddress>,
    private readonly dataSource: DataSource,
    private readonly families: WalletFamilies,
    private readonly sparkProofs: SparkIdentityProofs,
    private readonly networks: WalletNetworks,
  ) {}

  async upsert(walletAccountId: string, dto: UpsertAddressDto) {
    // Defence in depth: AddressFamilyGuard already refuses this over HTTP; this keeps any other caller of the
    // service from writing an address of a family that is off or of no effective network.
    this.families.assertEnabled(chainFamily(dto.chain));
    this.networks.assertAnyEffective(addressNetworks(dto.chain, dto.address));
    // A Spark address is checked before any database access: only a mainnet `spark1` address with the bare identity
    // key is stored (400 `AddressInvalid` otherwise). Its identity is stored only with a proof that the device holds
    // the key (docs/spark-spike.md, section 9): another user's public address alone is not enough.
    if (dto.chain === 'spark') {
      assertSparkAddress(dto.address);
      const { identityPublicKey } = decodeSparkAddress(dto.address) as { identityPublicKey: string };
      await this.sparkProofs.verify(walletAccountId, 'address', identityPublicKey, {
        challenge: dto.challenge,
        signature: dto.signature,
      });
    }
    // An EVM address has to be one, also before any database access; upper and lower case mean the same address.
    const evmAddress = dto.chain === 'ethereum' ? readEvmAddress(dto.address) : null;
    if (dto.chain === 'ethereum' && evmAddress === null) {
      throw walletError(400, 'AddressInvalid');
    }
    const isSame = (stored: string) =>
      stored === dto.address || (evmAddress !== null && stored.toLowerCase() === evmAddress);
    const existing = await this.addresses.findOneBy({ walletAccountId, chain: dto.chain });
    if (existing) {
      if (!isSame(existing.address)) {
        throw walletError(409, 'AddressConflict');
      }
      if (evmAddress !== null) {
        await registerEvmAddress(this.dataSource, walletAccountId, evmAddress);
      }
      return { chain: existing.chain, address: existing.address };
    }
    try {
      const saved = await this.dataSource.transaction(async (manager) => {
        const record = manager.create(PasskeyAddress, {
          walletAccountId,
          chain: dto.chain,
          address: dto.address,
        });
        const stored = await manager.save(record);
        if (evmAddress !== null) {
          await registerEvmAddress(manager, walletAccountId, evmAddress);
        }
        return stored;
      });
      return { chain: saved.chain, address: saved.address };
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        const current = await this.addresses.findOneBy({ walletAccountId, chain: dto.chain });
        if (current && isSame(current.address)) {
          return { chain: current.chain, address: current.address };
        }
        throw walletError(409, 'AddressConflict');
      }
      throw error;
    }
  }

  async list(walletAccountId: string) {
    const records = await this.addresses.find({
      where: { walletAccountId },
      order: { chain: 'ASC' },
    });
    // Only rows whose family is on and one of whose networks is effective (`addressNetworks`: a Bitcoin address by its
    // own network); the others stay stored and are listed again once their network is effective again.
    return records
      .filter(
        (record) =>
          this.families.isEnabled(chainFamily(record.chain)) &&
          this.networks.anyEffective(addressNetworks(record.chain, record.address)),
      )
      .map((record) => ({ chain: record.chain, address: record.address }));
  }
}
