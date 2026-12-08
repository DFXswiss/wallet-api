import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { walletError } from '../common/wallet-error';
import { findSecret } from './wallet-keys';

const OPAQUE_BODY_KEYS = 'opaqueBodyKeys';

/**
 * Names the top-level body fields of a route that hold the device's ciphertext (base64url, format-checked by the
 * service) and are therefore not scanned for a plaintext secret.
 */
export const OpaqueBodyKeys = (...keys: string[]) => SetMetadata(OPAQUE_BODY_KEYS, keys);

/**
 * Refuses a request that carries a private key, a seed, or a private extended key in plaintext (README, "Wallets"):
 * any string of the body (keys included, at any depth, except the ciphertext fields of {@link OpaqueBodyKeys}) or of
 * the path parameters that is a WIF key, an `xprv`/`tprv` (any private extended key), a mnemonic of 12 to 24 words, or
 * 32 bytes in hex answers 400 `PlaintextSecretRefused`. It runs after the session check and before validation and the
 * route, so nothing of such a request is stored or logged. The personal password never reaches this service in any
 * field: the device derives its keys from it.
 */
@Injectable()
export class PlaintextSecretGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): true {
    const request = context.switchToHttp().getRequest<Request>();
    const opaque = this.reflector.get<string[] | undefined>(OPAQUE_BODY_KEYS, context.getHandler()) ?? [];
    if (findSecret(request.body, new Set(opaque)) || findSecret(request.params)) {
      throw walletError(400, 'PlaintextSecretRefused');
    }
    return true;
  }
}
