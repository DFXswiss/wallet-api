import { ApiProperty, OmitType } from '@nestjs/swagger';
import { EXCHANGE_ROUTES, ExchangeRoute, QuoteRefusal, SLIPPAGE_BPS } from './exchange-quote';
import { RISKS, Risk } from './risks';
import { PendingRateChange, SavingsAction, SavingsVersion } from './savings';

const AMOUNT = 'An integer as a decimal string, in the smallest unit of the token (18 decimals).';

export class ContractStateDto {
  @ApiProperty({ description: 'The Ethereum block the state of the contract was read at.', example: 26744281 })
  block: number;

  @ApiProperty({ description: 'The time of that block, ISO 8601.' })
  readAt: string;

  @ApiProperty({ description: 'Whole seconds since then.' })
  ageSeconds: number;

  @ApiProperty({ description: 'True once the state is older than 60 seconds; a quote is refused then.' })
  stale: boolean;
}

export class ExchangeQuoteDto {
  @ApiProperty({ description: `The result at this state. ${AMOUNT}` })
  expected: string;

  @ApiProperty({ description: `The least result the contract is told to accept. ${AMOUNT}` })
  minimum: string;

  @ApiProperty({ description: `The fee the contract keeps, 0.3 %, in the token paid in. ${AMOUNT}` })
  fee: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: `ZCHF for one FPS before the exchange; null where it is one to one. ${AMOUNT}`,
  })
  spotPrice: string | null;

  @ApiProperty({
    description:
      'How much worse than the spot price the exchange is, fee included, in millionths: an integer as a decimal string.',
    example: '3098',
  })
  priceEffectPpm: string;
}

export class SlippageLimitsDto {
  @ApiProperty({ example: SLIPPAGE_BPS.min })
  min: number;

  @ApiProperty({ example: SLIPPAGE_BPS.max })
  max: number;

  @ApiProperty({ example: SLIPPAGE_BPS.default })
  default: number;
}

export class ExchangeLimitsDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: `The largest amount of a sale at this state; null for the other routes. ${AMOUNT}`,
  })
  maxAmount: string | null;

  @ApiProperty({ type: SlippageLimitsDto, description: 'The bounds of `slippageBps`, in basis points.' })
  slippageBps: SlippageLimitsDto;
}

export class ExchangeQuoteResponseDto {
  @ApiProperty({ enum: EXCHANGE_ROUTES })
  route: ExchangeRoute;

  @ApiProperty({ description: `What is paid in. ${AMOUNT}` })
  amount: string;

  @ApiProperty({ description: 'How far below `expected` the result may end, in basis points.' })
  slippageBps: number;

  @ApiProperty({ type: ExchangeQuoteDto, nullable: true, description: 'Null when the exchange is refused.' })
  quote: ExchangeQuoteDto | null;

  @ApiProperty({
    enum: ['amountTooSmall', 'amountTooLarge', 'reserveTooLow'],
    nullable: true,
    description: 'Why the contract would not carry the exchange out at this state; null with a quote.',
  })
  refusal: QuoteRefusal | null;

  @ApiProperty({ type: ExchangeLimitsDto })
  limits: ExchangeLimitsDto;

  @ApiProperty({ enum: RISKS, isArray: true, description: 'The risks to name before the user confirms.' })
  risks: readonly Risk[];

  @ApiProperty({ type: ContractStateDto })
  state: ContractStateDto;
}

export class PendingRateChangeDto {
  @ApiProperty({ description: 'The next yearly rate in millionths.' })
  ratePpm: number;

  @ApiProperty({ description: 'From when it may be put into force, ISO 8601.' })
  from: string;

  @ApiProperty({
    enum: ['announced', 'due', 'blocked'],
    description: '`due`: anybody can put it into force now; `blocked`: due, but the contract refuses it.',
  })
  state: PendingRateChange['state'];
}

export class SavingsRateDto {
  @ApiProperty({ enum: ['v2', 'v3'], description: '`v2` is the former savings contract, `v3` the current one.' })
  version: SavingsVersion;

  @ApiProperty({ description: 'The yearly rate in millionths, simple interest.', example: 70000 })
  ratePpm: number;

  @ApiProperty({ type: PendingRateChangeDto, nullable: true })
  pendingRateChange: PendingRateChangeDto | null;

  @ApiProperty({ description: 'Whether the contract takes deposits at the time of the request.' })
  takesDeposits: boolean;

  @ApiProperty({
    enum: ['deposit', 'withdraw', 'collect', 'reinvest'],
    isArray: true,
    description: 'What this service offers at the contract, whether or not it takes deposits now.',
  })
  actions: readonly SavingsAction[];

  @ApiProperty({ type: ContractStateDto })
  state: ContractStateDto;
}

export class SavingsRatesResponseDto {
  @ApiProperty({ type: SavingsRateDto, isArray: true })
  rates: SavingsRateDto[];
}

export class AccountStateDto extends OmitType(ContractStateDto, ['block', 'stale']) {
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'The Ethereum block the contracts were asked at; null after a reorg took it back, until the address is read again.',
    example: 26744281,
  })
  block: number | null;

  @ApiProperty({ description: 'True once the state is older than 60 seconds; its values are still answered.' })
  stale: boolean;
}

export class SavingsPositionDto {
  @ApiProperty({ enum: ['v2', 'v3'], description: '`v2` is the former savings contract, `v3` the current one.' })
  version: SavingsVersion;

  @ApiProperty({ description: `What is saved. ${AMOUNT}` })
  saved: string;

  @ApiProperty({ description: `What the contract answered as the interest not settled yet, at \`state\`. ${AMOUNT}` })
  interest: string;

  @ApiProperty({ description: `Interest that is set aside and can be claimed; always 0 at \`v2\`. ${AMOUNT}` })
  claimableInterest: string;

  @ApiProperty({
    description: 'True when settled interest is set aside instead of added to the savings; always false at `v2`.',
  })
  nonCompounding: boolean;

  @ApiProperty({
    type: SavingsRateDto,
    nullable: true,
    description: 'The entry of this contract in `GET savings/rates`; null while the rates were never read.',
  })
  rate: SavingsRateDto | null;
}

export class SharesDto {
  @ApiProperty({ type: String, nullable: true, description: `FPS; null while the balance is not known. ${AMOUNT}` })
  fps: string | null;

  @ApiProperty({ type: String, nullable: true, description: `WFPS; null while the balance is not known. ${AMOUNT}` })
  wfps: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When the balances were last read, ISO 8601; null before the first read, and after a reorg until the next one. A new block without anything for the address starts no read.',
  })
  balancesReadAt: string | null;

  @ApiProperty({
    description:
      'False while a contract did not answer at `balancesReadAt`, or a reorg took the block of a balance back: `fps` or `wfps` is then of an earlier read, or null.',
  })
  balancesCurrent: boolean;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description:
      'Whether the FPS can be redeemed; false without any. Null while it is not known: the last read did not give the balance of FPS, or the contract was not asked since that read, also after a reorg.',
  })
  redeemable: boolean | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'From when the FPS can be redeemed if nothing changes, ISO 8601, always to come. Null when they can, when there are none, while `redeemable` is null, and once the time has passed but the contract was not asked since.',
  })
  redeemableFrom: string | null;
}

export class AccountResponseDto {
  @ApiProperty({ type: String, nullable: true, description: 'The EVM address; null while the account has none.' })
  address: string | null;

  @ApiProperty({
    type: SavingsPositionDto,
    isArray: true,
    nullable: true,
    description:
      'Both savings contracts, the former one first, also without a position. Null while they are not known: `state` or its `block` is null.',
  })
  savings: SavingsPositionDto[] | null;

  @ApiProperty({ type: SharesDto, nullable: true, description: 'Null while `state` is null.' })
  shares: SharesDto | null;

  @ApiProperty({
    type: AccountStateDto,
    nullable: true,
    description: 'What the savings and the redemption were read at; null while the address was never read.',
  })
  state: AccountStateDto | null;
}

export class ReloadResponseDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When the account last asked for a reload, ISO 8601; a request while one runs moves it. Null while it never asked.',
  })
  requestedAt: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When a comparison with the chain that began after `requestedAt` ended, ISO 8601; null while the reload runs.',
  })
  doneAt: string | null;
}
