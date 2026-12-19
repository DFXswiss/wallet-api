import {
  Body,
  Controller,
  Delete,
  Get,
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
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { SparkFamilyGuard } from './spark-family.guard';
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
  SparkSendsQueryDto,
  StartSparkSessionDto,
  queryNumber,
} from './spark.dto';
import { SparkService } from './spark.service';

/**
 * The Spark routes of the device (docs/spark-spike.md, step S1). Every route answers from the database of wallet-api
 * only; the sync service runs the Breez SDK and talks to Spark (docs/architecture-rule.md). All of them answer 403
 * `WalletFamilyDisabled` while the spark family is off, before the session token is checked or looked up.
 */
@ApiTags('spark')
@ApiBearerAuth()
// The family check comes first: while spark is off, every route answers 403 before any token check or lookup.
@UseGuards(SparkFamilyGuard, SessionGuard)
@Controller('wallet/spark')
export class SparkController {
  constructor(private readonly spark: SparkService) {}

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

  @Get('sign-requests')
  signRequests(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
    @Query() query: SignRequestsQueryDto,
  ) {
    const signal = { aborted: false };
    // `close` also follows a normal answer; only a close before the answer was written means the client has gone.
    response.on('close', () => {
      if (!response.writableFinished) {
        signal.aborted = true;
      }
    });
    return this.spark.signRequests(request.walletAccountId as string, queryNumber(query.waitSeconds) ?? 0, signal);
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

  @Get('payments')
  payments(@Req() request: AuthenticatedRequest, @Query() query: SparkPaymentsQueryDto) {
    return this.spark.payments(request.walletAccountId as string, queryNumber(query.offset), queryNumber(query.limit));
  }

  @Post('receive')
  createReceive(@Req() request: AuthenticatedRequest, @Body() dto: CreateSparkReceiveDto) {
    return this.spark.createReceive(request.walletAccountId as string, dto);
  }

  @Get('receive/:id')
  receive(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.spark.receive(request.walletAccountId as string, id);
  }

  @Post('send')
  createSend(@Req() request: AuthenticatedRequest, @Body() dto: CreateSparkSendDto) {
    return this.spark.createSend(request.walletAccountId as string, dto);
  }

  @Get('sends')
  sends(@Req() request: AuthenticatedRequest, @Query() query: SparkSendsQueryDto) {
    return this.spark.sends(request.walletAccountId as string, query.open === 'true');
  }

  @Get('send/:id')
  send(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.spark.send(request.walletAccountId as string, id);
  }

  @Post('send/:id/signature')
  signSend(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SignSparkSendDto,
  ) {
    return this.spark.signSend(request.walletAccountId as string, id, dto.signature);
  }

  /** No body: the send goes back to be prepared again as it was requested. */
  @Post('send/:id/renew')
  renewSend(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.spark.renewSend(request.walletAccountId as string, id);
  }

  /**
   * The user confirmed the prepared send: while `transactionPasskeyConfirmation` is on with its `confirmation`, which is
   * checked and used up before the device signs anything; a send that needs a leaf swap is then swapped once.
   */
  @Post('send/:id/confirm')
  confirmSend(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmSparkSendDto,
  ) {
    return this.spark.confirmSend(request.walletAccountId as string, id, request.walletSessionKey, dto.confirmation);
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
