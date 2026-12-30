import {
  Body,
  Controller,
  Delete,
  Get,
  Head,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { SessionAccountService } from '../auth/session-account.service';
import { REQUEST_WAITED, REQUEST_WAITING } from '../common/request-time';
import { AuthenticatedRequest, SessionGuard, readBearerToken } from '../auth/session.guard';
import { RequireWalletNetwork, WalletNetworkGuard } from '../config/wallet-network.guard';
import { WalletNetwork, WalletNetworks } from '../config/wallet-networks';
import { SparkFamilyGuard } from './spark-family.guard';
import { SparkReceiveNetworkGuard, SparkSendNetworkGuard } from './spark-network.guard';
import { SPARK_WALLET_NETWORKS, sparkPaymentNetworks, sparkReceiveNetwork, storedSendNetwork } from './spark-networks';
import {
  AnswerSignRequestDto,
  ConfirmSparkSendDto,
  CreateSparkReceiveDto,
  CreateSparkSendDto,
  RefuseSignRequestDto,
  SignRequestsQueryDto,
  SignSparkSendDto,
  SparkIdentityChallengeDto,
  SparkPaymentsQueryDto,
  SparkSendQueryDto,
  SparkSendsQueryDto,
  StartSparkSessionDto,
  queryNumber,
} from './spark.dto';
import { SparkService } from './spark.service';

/** A signal of a long poll that aborts when the client has gone before the answer was written. */
export function clientGone(response: Response): AbortSignal {
  const controller = new AbortController();
  // A client that went while the guards ran closed its connection before this listener existed: the response or its
  // socket is destroyed already (as `LiveEventsStream.start` checks). A pipelined request whose response still waits in
  // the queue has no socket of its own yet, so the socket of its request counts too.
  if (
    response.destroyed ||
    response.writableEnded ||
    Boolean(response.socket?.destroyed) ||
    Boolean(response.req?.socket?.destroyed)
  ) {
    controller.abort();
  }
  // `close` also follows a normal answer; only a close before the answer was written means the client has gone.
  response.on('close', () => {
    if (!response.writableFinished) {
      controller.abort();
    }
  });
  return controller.signal;
}

/**
 * The Spark routes of the device (docs/spark-spike.md, step S1). Every route answers from the database of wallet-api
 * only; the sync service runs the Breez SDK and talks to Spark (docs/architecture-rule.md). All of them answer 403
 * `WalletFamilyDisabled` while the spark family is off, before the session token is checked or looked up, and 403
 * `WalletNetworkDisabled` while the networks Spark and Lightning are both switched off (README.md, "Wallet networks"):
 * the session, the state, the sign requests and the payments belong to the one Spark wallet both run on. A receive or a
 * send of one network is refused while that network is switched off, and so are reading and signing a stored one.
 */
@ApiTags('spark')
@ApiBearerAuth()
// The family check comes first: while spark is off, every route answers 403 before any token check or lookup.
@RequireWalletNetwork(...SPARK_WALLET_NETWORKS)
@UseGuards(SparkFamilyGuard, WalletNetworkGuard, SessionGuard)
@Controller('wallet/spark')
export class SparkController {
  constructor(
    private readonly spark: SparkService,
    private readonly networks: WalletNetworks,
    private readonly sessions: SessionAccountService,
  ) {}

  /** 403 `WalletNetworkDisabled` for a stored receive or send of a network that is switched off now. */
  private refuseSwitchedOff(network: WalletNetwork | undefined): void {
    if (network) {
      this.networks.assertSwitchedOn(network);
    }
  }

  /** The answer of `GET send/:id` without a wait: the send of the account, refused while its network is off. */
  private async sendAtOnce(accountId: string, id: string) {
    const view = await this.spark.send(accountId, id);
    this.refuseSwitchedOff(storedSendNetwork(view.destination));
    return view;
  }

  /** Reads the account's send (404 as `GET send/:id`) and refuses it while its network is switched off. */
  private async refuseStoredSend(accountId: string, id: string): Promise<void> {
    this.refuseSwitchedOff(storedSendNetwork((await this.spark.send(accountId, id)).destination));
  }

  @Post('identity-challenge')
  identityChallenge(@Req() request: AuthenticatedRequest, @Body() dto: SparkIdentityChallengeDto) {
    return this.spark.issueIdentityChallenge(request.walletAccountId as string, dto.identityPublicKey, dto.purpose);
  }

  @Put('session')
  startSession(@Req() request: AuthenticatedRequest, @Body() dto: StartSparkSessionDto) {
    return this.spark.startSession(request.walletAccountId as string, dto.identityPublicKey, {
      challenge: dto.challenge,
      signature: dto.signature,
    });
  }

  @Delete('session')
  @HttpCode(204)
  async endSession(@Req() request: AuthenticatedRequest): Promise<void> {
    await this.spark.endSession(request.walletAccountId as string);
  }

  @Get('state')
  state(@Req() request: AuthenticatedRequest) {
    return this.spark.state(request.walletAccountId as string);
  }

  /** No body: starts a full comparison with the Spark network, or joins the one that runs (`SparkService.startRefresh`). */
  @Post('refresh')
  @HttpCode(202)
  refresh(@Req() request: AuthenticatedRequest) {
    return this.spark.startRefresh(request.walletAccountId as string);
  }

  @Get('sign-requests')
  signRequests(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
    @Query() query: SignRequestsQueryDto,
  ) {
    return this.spark.signRequests(
      request.walletAccountId as string,
      queryNumber(query.waitSeconds) ?? 0,
      clientGone(response),
    );
  }

  @Post('sign-requests/:id/answer')
  @HttpCode(204)
  async answer(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AnswerSignRequestDto,
  ): Promise<void> {
    await this.spark.answerSignRequest(request.walletAccountId as string, id, dto.answer);
  }

  @Post('sign-requests/:id/refusal')
  @HttpCode(204)
  async refuse(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefuseSignRequestDto,
  ): Promise<void> {
    await this.spark.refuseSignRequest(request.walletAccountId as string, id, dto.code);
  }

  // Only the payments of networks that are switched on (`sparkPaymentNetworks`); `offset` and `limit` still count the
  // stored rows, so a page may hold fewer entries and the next page goes on after the rows left out.
  @Get('payments')
  async payments(@Req() request: AuthenticatedRequest, @Query() query: SparkPaymentsQueryDto) {
    const answer = await this.spark.payments(
      request.walletAccountId as string,
      queryNumber(query.offset),
      queryNumber(query.limit),
    );
    return {
      ...answer,
      payments: answer.payments.filter((payment) =>
        sparkPaymentNetworks(payment.kind).every((network) => this.networks.isSwitchedOn(network)),
      ),
    };
  }

  @Post('receive')
  @UseGuards(SparkReceiveNetworkGuard)
  createReceive(@Req() request: AuthenticatedRequest, @Body() dto: CreateSparkReceiveDto) {
    return this.spark.createReceive(request.walletAccountId as string, dto);
  }

  @Get('receive/:id')
  async receive(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const view = await this.spark.receive(request.walletAccountId as string, id);
    this.refuseSwitchedOff(sparkReceiveNetwork(view.method));
    return view;
  }

  @Post('send')
  @UseGuards(SparkSendNetworkGuard)
  createSend(@Req() request: AuthenticatedRequest, @Body() dto: CreateSparkSendDto) {
    return this.spark.createSend(request.walletAccountId as string, dto);
  }

  // Only the sends of networks that are switched on, as `GET send/:id` answers them.
  @Get('sends')
  async sends(@Req() request: AuthenticatedRequest, @Query() query: SparkSendsQueryDto) {
    const answer = await this.spark.sends(request.walletAccountId as string, query.open === 'true');
    return {
      ...answer,
      sends: answer.sends.filter((send) => {
        const network = storedSendNetwork(send.destination);
        return network === undefined || this.networks.isSwitchedOn(network);
      }),
    };
  }

  /**
   * `HEAD send/:id` as before the long poll: Express would hand it to the `GET` handler below, whose query values are
   * validated; `HEAD` takes no query values, never waits and answers what `GET` without them answers.
   */
  @Head('send/:id')
  sendHead(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.sendAtOnce(request.walletAccountId as string, id);
  }

  /**
   * With `waitSeconds` and `knownStatus` a long poll (`SparkService.awaitSend`): it answers as soon as the send changes.
   * During a wait the checks run in the order of the guards and the route without a wait: the switches and the session
   * (after every read of the request; the watch of all waits checks the session with every poll), the send (404), the
   * network of the send; so each answers as it would at once. A client that went
   * while the guards ran does not wait: the route answers as without the values and polls nothing.
   */
  @Get('send/:id')
  async send(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SparkSendQueryDto,
  ) {
    const accountId = request.walletAccountId as string;
    const signal =
      query.waitSeconds === undefined || query.knownStatus === undefined ? undefined : clientGone(response);
    // A client that went while the guards ran gets no wait: the route answers as at once and polls nothing.
    if (!signal || signal.aborted) {
      return this.sendAtOnce(accountId, id);
    }
    const token = readBearerToken(request) as string;
    const session = await this.sessions.session(token);
    return this.spark.awaitSend(accountId, id, query.knownStatus as string, Number(query.waitSeconds), {
      session: session.id,
      expiresAt: session.expiresAt,
      signal,
      checkSwitches: () => this.networks.assertServed(SPARK_WALLET_NETWORKS),
      recheck: async () => {
        // A client that goes during the check stops it before its session statement.
        await this.sessions.requireAccountId(token, signal);
      },
      checkSend: (send) => this.refuseSwitchedOff(storedSendNetwork(send.destination)),
      // The wait for a change is no part of the measure (docs/response-time-rule.md, section 2): the logged response time
      // leaves it out, also the time of a wait that runs when the client goes away.
      waiting: (maxMs) => response.emit(REQUEST_WAITING, maxMs),
      waited: (ms) => response.emit(REQUEST_WAITED, ms),
    });
  }

  // A prepared send of a network that is switched off now is not signed, so the sync service never publishes it; the
  // device can still refuse it (`send/:id/refusal`), which only closes it.
  @Post('send/:id/signature')
  async signSend(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SignSparkSendDto,
  ) {
    const accountId = request.walletAccountId as string;
    await this.refuseStoredSend(accountId, id);
    return this.spark.signSend(accountId, id, dto.signature);
  }

  /** No body: the send goes back to be prepared again as it was requested; not for a network that is switched off. */
  @Post('send/:id/renew')
  async renewSend(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const accountId = request.walletAccountId as string;
    await this.refuseStoredSend(accountId, id);
    return this.spark.renewSend(accountId, id);
  }

  /**
   * The user confirmed the prepared send: while `transactionPasskeyConfirmation` is on with its `confirmation`, which is
   * checked and used up before the device signs anything; a send that needs a leaf swap is then swapped once. A send of
   * a network that is switched off is refused before its confirmation is used up.
   */
  @Post('send/:id/confirm')
  async confirmSend(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmSparkSendDto,
  ) {
    const accountId = request.walletAccountId as string;
    await this.refuseStoredSend(accountId, id);
    return this.spark.confirmSend(accountId, id, request.walletSessionKey, dto.confirmation);
  }

  @Post('send/:id/refusal')
  refuseSend(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefuseSignRequestDto,
  ) {
    return this.spark.refuseSend(request.walletAccountId as string, id, dto.code);
  }
}
