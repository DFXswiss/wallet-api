import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Response } from 'express';

/**
 * Sets `Cache-Control: no-store` before the other guards of a route run, so that their refusals (403
 * `WalletFeatureDisabled` of WalletFeatureGuard) are never stored by a cache: a stored 403 would outlive switching the
 * feature on. A handler that answers successfully replaces the header with its own. It refuses nothing.
 */
@Injectable()
export class NoStoreGuard implements CanActivate {
  canActivate(context: ExecutionContext): true {
    context.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'no-store');
    return true;
  }
}
