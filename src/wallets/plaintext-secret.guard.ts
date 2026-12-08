import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { walletError } from '../common/wallet-error';
import { findSecret } from './wallet-keys';

/**
 * Refuses a request that carries a private key, a seed, or the personal password in plaintext (README, "Wallets"): any
 * string of the body (keys and values at any depth, the device's ciphertexts and slots included) or of the path
 * parameters that is or contains a WIF key or a private extended key (`xprv`, `tprv`, ..., also with an origin or
 * inside a descriptor), that holds a mnemonic (12 or more words in a row, also spread over a list) or is 32 bytes in
 * hex, or a field named like a secret (`password`, `mnemonic`, `privateKey`, ...) answers 400 `PlaintextSecretRefused`. It runs after the session check and
 * before validation and the route, so nothing of such a request is stored or logged.
 */
@Injectable()
export class PlaintextSecretGuard implements CanActivate {
  canActivate(context: ExecutionContext): true {
    const request = context.switchToHttp().getRequest<Request>();
    if (findSecret(request.body) || findSecret(request.params)) {
      throw walletError(400, 'PlaintextSecretRefused');
    }
    return true;
  }
}
