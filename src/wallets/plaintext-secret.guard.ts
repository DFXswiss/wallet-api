import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { walletError } from '../common/wallet-error';
import { findPlaintextSecret } from '../encrypted-secret/plaintext-secret';

/**
 * Refuses a request that carries a private key, a seed, or the personal password in plaintext (README, "Wallets"): the
 * body (keys and values at any depth, the device's ciphertexts and slots included), the path parameters, and the query
 * parameters go through the one detector of `src/encrypted-secret/plaintext-secret.ts`, which the password wallet uses as
 * well, and a find answers 400 `PlaintextSecretRefused`. It runs after the session check and before validation and the
 * route, so nothing of such a request is stored or logged.
 */
@Injectable()
export class PlaintextSecretGuard implements CanActivate {
  canActivate(context: ExecutionContext): true {
    const request = context.switchToHttp().getRequest<Request>();
    if (
      findPlaintextSecret(request.body) ||
      findPlaintextSecret(request.params) ||
      findPlaintextSecret(request.query)
    ) {
      throw walletError(400, 'PlaintextSecretRefused');
    }
    return true;
  }
}
