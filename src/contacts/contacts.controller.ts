import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import { PlaintextSecretGuard } from '../wallets/plaintext-secret.guard';
import { ChangeContactDto, ContactDto, ContactListDto, CreateContactDto, DeleteContactDto } from './contacts.dto';
import { ContactsLimiter } from './contacts.limiter';
import { ContactsService } from './contacts.service';

/**
 * The pipe of a write. The service's global pipe (src/app-setup.ts) strips unknown fields without a word and does not
 * run for this parameter (its type is a plain object); this one refuses them and hands the body on unchanged.
 */
const bodyPipe = (expectedType: new () => object) =>
  new ValidationPipe({ expectedType, whitelist: true, forbidNonWhitelisted: true, transform: false });

const DUPLICATE = '`ContactAddressDuplicate`: the address is in the book already, `contact` names where.';

/**
 * `/v1/wallet/contacts` (README.md, "Contacts"): the contact book of the session's account, in every environment;
 * `features.contacts` of `GET /v1/wallet/config` tells a client that this service has it. Order: SessionGuard (401),
 * PlaintextSecretGuard (400 `PlaintextSecretRefused`), the pipe of a write (400 `BadRequest` for an unknown field), the
 * per-account budget (429 `ContactsRateLimited`), then the service, which reads and writes only this service's database.
 * A change and a deletion are a POST, as every change of this service; the answers are never cached.
 */
@ApiTags('contacts')
@ApiBearerAuth()
@ApiTooManyRequestsResponse({ type: WalletErrorResponseDto, description: '`ContactsRateLimited`, with `Retry-After`.' })
@UseGuards(SessionGuard, PlaintextSecretGuard)
@Controller('wallet/contacts')
export class ContactsController {
  constructor(
    private readonly contacts: ContactsService,
    private readonly limiter: ContactsLimiter,
  ) {}

  private budget(kind: 'read' | 'write', request: AuthenticatedRequest, response: Response): string {
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.limiter.take(kind, walletAccountId);
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
      throw walletError(429, 'ContactsRateLimited');
    }
    return walletAccountId;
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: ContactListDto })
  list(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response): Promise<ContactListDto> {
    return this.contacts.list(this.budget('read', request, response));
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @ApiBody({ type: CreateContactDto })
  @ApiCreatedResponse({ type: ContactDto })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto })
  @ApiConflictResponse({ type: WalletErrorResponseDto, description: `\`ContactLimit\`. ${DUPLICATE}` })
  create(
    @Req() request: AuthenticatedRequest,
    @Body(bodyPipe(CreateContactDto)) body: Record<string, unknown>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ContactDto> {
    return this.contacts.create(this.budget('write', request, response), body);
  }

  @Post(':id')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiBody({ type: ChangeContactDto })
  @ApiOkResponse({ type: ContactDto, description: 'The contact after the change.' })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto })
  @ApiNotFoundResponse({ type: WalletErrorResponseDto, description: '`ContactNotFound`.' })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description: `${DUPLICATE} \`ContactChanged\`: the contact is no longer the one of the \`version\` the body names.`,
  })
  change(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body(bodyPipe(ChangeContactDto)) body: Record<string, unknown>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ContactDto> {
    return this.contacts.change(this.budget('write', request, response), id, body);
  }

  @Post(':id/delete')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiNoContentResponse()
  @ApiBody({ type: DeleteContactDto, required: false })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto })
  @ApiNotFoundResponse({ type: WalletErrorResponseDto, description: '`ContactNotFound`.' })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description: '`ContactChanged`: the contact is no longer the one of the `version` the body names.',
  })
  delete(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body(bodyPipe(DeleteContactDto)) body: Record<string, unknown> | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    return this.contacts.delete(this.budget('write', request, response), id, body);
  }
}
