import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import type { EvmFees } from './evm-api.types';
import { evmFees } from './evm-fees';
import { EvmNetworkGuard } from './evm-network.guard';
import { EVM_NETWORKS, EVM_NETWORK_IDS, EvmNetworkId } from './evm-networks';
import { EvmReadStore } from './evm-read.store';
import { EvmFeesDto } from './evm.dto';

// Guard order: EvmNetworkGuard (403 WalletFamilyDisabled, 404 EvmNetworkUnknown, 403 WalletNetworkDisabled), then
// SessionGuard. Every route reads the database only; the sync service alone asks the provider.
@ApiTags('evm')
@ApiBearerAuth()
@UseGuards(EvmNetworkGuard, SessionGuard)
@Controller('wallet/evm/:network')
export class EvmController {
  constructor(private readonly store: EvmReadStore) {}

  /** The fees the sync service stored last, with their time. */
  @Get('fees')
  @ApiParam({ name: 'network', enum: EVM_NETWORK_IDS })
  @ApiOkResponse({ type: EvmFeesDto })
  @ApiForbiddenResponse({
    type: WalletErrorResponseDto,
    description: '`WalletFamilyDisabled`, `WalletNetworkDisabled`',
  })
  @ApiNotFoundResponse({ type: WalletErrorResponseDto, description: '`EvmNetworkUnknown`' })
  @ApiServiceUnavailableResponse({ type: WalletErrorResponseDto, description: '`FeeEstimatesUnavailable`' })
  async fees(@Param('network') network: EvmNetworkId): Promise<EvmFees> {
    const stored = await this.store.fees(network);
    if (stored === null) {
      throw walletError(503, 'FeeEstimatesUnavailable');
    }
    return evmFees(EVM_NETWORKS[network], stored);
  }
}
