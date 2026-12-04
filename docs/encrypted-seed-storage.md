# Encrypted seed storage (planned model)

Status: planned. No code implements it yet. The rule that allows it is CONTRIBUTING.md, section "Seeds and private
keys: encrypted only, never in plaintext". This note describes the model that later pull requests build; each of them
may refine a detail, never the rule.

The model follows the portable profile of the one account model in DFXswiss/agent,
[ADR-563 §17](https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/563-one-account-model.md), with the
OPAQUE profile of
[04-crypto.md §4.17](https://github.com/DFXswiss/agent/blob/develop/docs/platform/spec/04-crypto.md). Where this note
and those documents differ, those documents win and this note is corrected.

## Owner decision of 2026-12-04 (decision 7)

> encrypted wallet seeds MAY be stored in wallet-api (required for the system to work); the wallet-api CONTRIBUTING
> rule 'seeds or private keys never move into the service' must be amended accordingly (encrypted only, never
> plaintext). The password method is offered for all wallets, including wallets holding funds; no restriction by
> balance.

## What is protected

The protected secret is the wallet seed (BIP-39 entropy). An existing wallet's seed (today derived on the device from
the passkey's PRF output) becomes the protected secret and is encrypted once per sign-in method the wallet adds. A new
wallet draws a random seed on the device and encrypts it under every method it adds, a PRF method included.

## Slots: one ciphertext per sign-in method

Each sign-in method of a wallet has one slot: the seed, encrypted on the device under a key-encryption key (KEK) that
only that method yields on the device. Every slot is bound to the wallet account and to its slot name (the account and
the slot name enter the associated data of the encryption), so a ciphertext cannot be moved to another account or slot.

| Method                          | Slot                      | How the device obtains the KEK                           |
| ------------------------------- | ------------------------- | -------------------------------------------------------- |
| Passkey with PRF                | `passkey:<credential>`    | HKDF over the passkey's PRF output                       |
| Password                        | `password` (one at most)  | HKDF over the OPAQUE export key (RFC 9807)               |
| Passphrase of a passkey w/o PRF | `passphrase:<credential>` | HKDF over the OPAQUE export key of that passphrase       |
| Public key (access key)         | `key:<key_id>`            | HPKE to the key's X25519 half; its Ed25519 half signs in |

- **Passkey with PRF.** Unchanged sign-in; the PRF output never leaves the device.
- **Password.** OPAQUE-3DH of [RFC 9807](https://www.rfc-editor.org/rfc/rfc9807) with ristretto255, SHA-512 and
  Argon2id as key stretching, implemented with [`@serenity-kit/opaque`](https://github.com/serenity-kit/opaque) on the
  device and in this service (it runs in Node). The password never leaves the device; the service stores the OPAQUE
  registration record only, and the export key that yields the KEK is known only to the device after a successful
  login. The OPAQUE server setup (OPRF seed, server key-exchange key pair, fake key pair) is the service's own secret,
  not a key of a wallet: it is kept in the service's environment, never in the database, an export, or a backup, and it
  is never a key that opens a slot. A copy of the database alone therefore allows no offline guess. Unknown handles get the
  fake answer of RFC 9807 §10.9, so a login does not tell whether a wallet exists.
- **Passphrase for a passkey without PRF.** A passkey that gives no PRF output still signs in; the device then asks for
  a passphrase, registered with OPAQUE under that passkey's credential. The device shows one plain, non-blocking notice
  that this combination does not reach the highest security level.
- **Public key.** An X25519 + Ed25519 key pair drawn on the device. The Ed25519 half proves possession (it may follow
  the existing address-signature login); opening the seed always needs the X25519 half, because a signature key alone
  cannot open a slot.

Changing the methods of a wallet:

- **Adding or replacing a slot** needs the opened seed on the device (only it can make a slot) and a proof made with the
  opened seed, which the service checks before it stores the slot. No server path can grant decryption.
- **Every add, replace, or remove** needs a fresh proof of a method of the wallet: a sign-in that finished at most
  300 s ago, or a proof ceremony
  ([ADR-563 §7.2](https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/563-one-account-model.md)).
- **Removal** deletes the method's slot and record; the last sign-in method of a wallet cannot be removed.

## Domain prefix

Every label is used under this product's own prefix `P = "<product>/v1/"`: in every HKDF info, every associated data,
every signature text, the OPAQUE client identity, the OPAQUE record identifier, and the OPAQUE server identity (the
OPAQUE context stays empty). The prefix is a protocol constant of this product, not a host name of a deployment; the
first code pull request fixes it. A ciphertext, signature, or OPAQUE record made for one product is never accepted by
another.

## Email handle

The email address is only the login handle of the password method. It is normalised as 04-crypto.md §4.17 defines and
verified once, when it is added, with one mail that carries a code. Only a verified handle finds a record at login. The
email is never a login factor and never a recovery path: no login sends a mail, a link, or a code, and no mail ever
gives access to a wallet. How the verification mail leaves the system must follow
[the architecture rule](architecture-rule.md); that is decided before the pull request that adds it.

## No reset

There is no password, passphrase, or email reset. A forgotten password means another method of the wallet (or its
recovery means, where one exists); otherwise the seed is lost. When a password or passphrase is set, the device shows
one plain notice that the wallet cannot be recovered if it is lost.

## Strength floor

The password method is offered for every wallet, whatever it holds. Because an offline guess after a full compromise of
this service would be a theft, the strength rule is a floor and is never lowered: a password or passphrase is accepted
only when zxcvbn 4.4.2 estimates at least 2^60 guesses, or when it is a passphrase generated on the device from at
least five words drawn uniformly from the EFF large word list (7776 words, about 64.6 bits). Short PINs never pass. The
device checks it (the service never sees the secret); the offer to generate a passphrase stands next to every password
and passphrase field.

## Online limits

Every OPAQUE login counts against the same limits, whatever endpoint carries it (password login, passphrase unlock, a
proof with a password): 5 attempts per hour per source address and 20 per day per handle (per credential for a
passphrase); every login start counts, a successful finish returns its count. A registration draws a fresh record
identifier and evaluates no existing record, so it is no guessing oracle.

## What this service stores and sees

Stored: the slot ciphertexts, the OPAQUE registration records, the handles (in clear), the public halves of keys and
passkeys, and the proofs that came with each slot. Never stored, logged, or received: a wallet seed, a wallet private
key (any key derived from the seed), a passkey private key, a password, a passphrase, a PRF output, an OPAQUE export
key, or a KEK. For the sign-in methods this service holds only its own OPAQUE server setup, in its environment
(section "Slots"); it opens no slot.
