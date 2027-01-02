import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional } from 'class-validator';
import {
  CONTACT_ADDRESS_KINDS,
  MAX_ADDRESSES_PER_CONTACT,
  MAX_CONTACT_NAME_LENGTH,
} from '../migrations/1799492160000-WalletContacts';
import type { ContactAddressFamily, ContactAddressKind, UnusableReason } from './contact-addresses';
import { MAX_CONTACTS } from './contacts.store';

export class ContactAddressDto {
  @ApiProperty({
    format: 'uuid',
    description: 'The id of the address; it stays while the contact keeps the address, also when its name changes.',
  })
  id: string;

  @ApiProperty({
    description: 'The address in its canonical form, as the send routes and POST /v1/wallet/destination take it.',
  })
  address: string;

  @ApiProperty({ enum: CONTACT_ADDRESS_KINDS })
  kind: ContactAddressKind;

  @ApiProperty({ enum: ['bitcoin', 'spark'], description: 'The wallet family that pays it.' })
  family: ContactAddressFamily;

  @ApiProperty({
    example: 'Bitcoin',
    description: 'The network it was saved for, an id of `networks` in GET /v1/wallet/config.',
  })
  network: string;

  @ApiProperty({
    description: 'Whether the account can pay it now: its network is on here and belongs to the network mode.',
  })
  usable: boolean;

  @ApiPropertyOptional({
    enum: ['otherNetwork', 'unsupported'],
    description:
      'Exactly while `usable` is false: `unsupported` when this environment does not pay the kind or the network, ' +
      '`otherNetwork` when the address belongs to the other network mode of the account.',
  })
  reason?: UnusableReason;

  @ApiProperty({
    format: 'date-time',
    description: 'When this address was stored. Another address is a new entry with an id and a time of its own.',
  })
  created: string;
}

export class ContactDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ maxLength: MAX_CONTACT_NAME_LENGTH })
  name: string;

  @ApiProperty({
    description:
      'An opaque text that is another one whenever the name or the addresses are other ones. A change and ' +
      '`POST /v1/wallet/contacts/:id/delete-unchanged` hand it back as `version`, so they are made only while the ' +
      'contact still is this one.',
  })
  version: string;

  @ApiProperty({ type: [ContactAddressDto], description: 'At least one, in the order they were given.' })
  addresses: ContactAddressDto[];

  @ApiProperty({ format: 'date-time' })
  created: string;

  @ApiProperty({ format: 'date-time' })
  updated: string;
}

export class ContactLimitsDto {
  @ApiProperty({ example: MAX_CONTACTS, description: 'The most contacts of an account.' })
  contacts: number;

  @ApiProperty({ example: MAX_ADDRESSES_PER_CONTACT, description: 'The most addresses of a contact.' })
  addressesPerContact: number;

  @ApiProperty({ example: MAX_CONTACT_NAME_LENGTH, description: 'The longest name, in characters.' })
  nameLength: number;
}

export class ContactListDto {
  @ApiProperty({ type: [ContactDto], description: 'Ordered by name without regard to case, then by id.' })
  contacts: ContactDto[];

  @ApiProperty({ type: ContactLimitsDto })
  limits: ContactLimitsDto;
}

export class ContactAddressRequestDto {
  @ApiProperty({
    description:
      'A Bitcoin address (also as a bitcoin: URI without parameters), a Spark address, or a Lightning address.',
  })
  address: string;
}

const NAME = { type: String, maxLength: MAX_CONTACT_NAME_LENGTH, description: '1 to 64 characters after trimming.' };

// The decorators of the two requests only name the fields: the pipe of the routes refuses any other field (400
// `BadRequest`), and the service checks the values, each with a code of its own.
export class CreateContactDto {
  @ApiProperty(NAME)
  @IsOptional()
  name?: unknown;

  @ApiProperty({ type: [ContactAddressRequestDto], minItems: 1, maxItems: MAX_ADDRESSES_PER_CONTACT })
  @IsOptional()
  addresses?: unknown;
}

export class ChangeContactDto {
  @ApiPropertyOptional(NAME)
  @IsOptional()
  name?: unknown;

  @ApiPropertyOptional({
    type: [ContactAddressRequestDto],
    minItems: 1,
    maxItems: MAX_ADDRESSES_PER_CONTACT,
    description: 'The whole new list; an address the contact had already keeps its id and its time.',
  })
  @IsOptional()
  addresses?: unknown;

  @ApiPropertyOptional({
    type: String,
    maxLength: 64,
    description:
      'The `version` of the contact the change was made from. With it the change is made only while the contact still ' +
      'is that one: 409 `ContactChanged` when another change came first, and the contact as it is when it already has ' +
      'every value this change names (a repeated request). Without it the change is made whatever the contact is now.',
  })
  @IsOptional()
  version?: unknown;
}

/** The body of `POST /v1/wallet/contacts/:id/delete-unchanged`; the service refuses one without its `version`. */
export class DeleteUnchangedContactDto {
  @ApiProperty({
    type: String,
    maxLength: 64,
    description:
      'The `version` of the contact the user decided to delete. The contact is deleted only while it still is that ' +
      'one: 409 `ContactChanged` when a change came first.',
  })
  @IsOptional()
  version?: unknown;
}
