import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { createHash } from 'node:crypto';
import { walletError } from '../common/wallet-error';
import { SessionAccountService } from './session-account.service';

/**
 * A request `SessionGuard` accepted: `walletAccountId` is its account, `walletSessionKey` the SHA-256 of its session
 * token (hex), which tells two sessions of one account apart without storing the token.
 */
export type AuthenticatedRequest = Request & { walletAccountId?: string; walletSessionKey?: string };

export function readBearerToken(request: Request): string | undefined {
  const header = request.headers.authorization;
  if (!header) {
    return undefined;
  }
  const [scheme, token, ...extra] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token || extra.length > 0) {
    return undefined;
  }
  return token;
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly accounts: SessionAccountService) {}

  async canActivate(context: ExecutionContext): Promise<true> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = readBearerToken(request);
    if (!token) {
      throw walletError(401, 'SessionRequired');
    }
    request.walletAccountId = await this.accounts.requireAccountId(token);
    request.walletSessionKey = createHash('sha256').update(token).digest('hex');
    return true;
  }
}
