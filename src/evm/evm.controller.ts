import { Controller, Get, Header, Param, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import { EvmAccountService } from './evm-account.service';
import type { EvmAccount, EvmFees, EvmTransactionPage } from './evm-api.types';
import { evmFees } from './evm-fees';
import { EvmNetworkGuard } from './evm-network.guard';
import { EVM_NETWORKS, EVM_NETWORK_IDS, EvmNetworkId } from './evm-networks';
import { EvmReadStore } from './evm-read.store';
import {
  EvmAccountDto,
  EvmAccountQueryDto,
  EvmFeesDto,
  EvmTransactionPageDto,
  EvmTransactionsQueryDto,
} from './evm.dto';

// Guard order: EvmNetworkGuard (403 WalletFamilyDisabled, 404 EvmNetworkUnknown, 403 WalletNetworkDisabled), then
// SessionGuard. Every route reads the database only; the sync service alone asks the provider. What describes one
// account is never stored by a cache.
@ApiTags('evm')
@ApiBearerAuth()
@ApiForbiddenResponse({
  type: WalletErrorResponseDto,
  description: '`WalletFamilyDisabled`, `WalletNetworkDisabled`',
})
@ApiNotFoundResponse({ type: WalletErrorResponseDto, description: '`EvmNetworkUnknown`' })
@UseGuards(EvmNetworkGuard, SessionGuard)
@Controller('wallet/evm/:network')
export class EvmController {
  constructor(
    private readonly store: EvmReadStore,
    private readonly accounts: EvmAccountService,
  ) {}

  /** The address of the account on the network and its balances; a reload also wakes the sync service. */
  @Get('account')
  @Header('Cache-Control', 'no-store')
  @ApiParam({ name: 'network', enum: EVM_NETWORK_IDS })
  @ApiOkResponse({
    type: EvmAccountDto,
    description:
      'What is stored. Without `refresh=false` the request also asks for a comparison with the newest block of the ' +
      'chain, read after the request, and each request is compared at once. Only the look at the transfer index, for ' +
      'what the blocks do not explain, is made at most once in ten seconds for an address; one within them follows ' +
      'when they are over. `refreshing` is true until all of it has ended, which the live event `chain` tells.',
  })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto, description: '`BadRequest`' })
  @ApiConflictResponse({ type: WalletErrorResponseDto, description: '`AddressNotRegistered`' })
  account(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Query() query: EvmAccountQueryDto,
  ): Promise<EvmAccount> {
    return this.accounts.account(request.walletAccountId as string, network, query.refresh !== 'false');
  }

  /** The movements of the address, newest first, in pages. */
  @Get('transactions')
  @Header('Cache-Control', 'no-store')
  @ApiParam({ name: 'network', enum: EVM_NETWORK_IDS })
  @ApiOkResponse({ type: EvmTransactionPageDto })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto, description: '`BadRequest`' })
  @ApiConflictResponse({ type: WalletErrorResponseDto, description: '`AddressNotRegistered`' })
  transactions(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Query() query: EvmTransactionsQueryDto,
  ): Promise<EvmTransactionPage> {
    const limit = query.limit === undefined ? undefined : Number(query.limit);
    return this.accounts.transactions(request.walletAccountId as string, network, { ...query, limit });
  }

  /** The fees the sync service stored last, with their time. */
  @Get('fees')
  @ApiParam({ name: 'network', enum: EVM_NETWORK_IDS })
  @ApiOkResponse({ type: EvmFeesDto })
  @ApiServiceUnavailableResponse({ type: WalletErrorResponseDto, description: '`FeeEstimatesUnavailable`' })
  async fees(@Param('network') network: EvmNetworkId): Promise<EvmFees> {
    const stored = await this.store.fees(network);
    if (stored === null) {
      throw walletError(503, 'FeeEstimatesUnavailable');
    }
    return evmFees(EVM_NETWORKS[network], stored);
  }
}
