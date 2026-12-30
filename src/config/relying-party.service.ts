import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../common/wallet-error';
import { isKnownEnvironment, profileEnvironmentOf } from './environment';
import { RelyingParty, evaluateLocalRelyingParty, evaluateRelyingParty } from './relying-party';

@Injectable()
export class RelyingPartyService {
  constructor(private readonly config: ConfigService) {}

  /**
   * The environment of the relying parties: that of the test profile of a local run (`WALLET_LOC_PROFILE`,
   * `profileEnvironment`), else `ENVIRONMENT`; an unknown `ENVIRONMENT` stays as it is and configures nothing.
   */
  private get environment(): string | undefined {
    const raw = this.config.get<string>('ENVIRONMENT');
    return isKnownEnvironment(raw) ? profileEnvironmentOf(this.config) : raw;
  }

  get status() {
    const environment = this.environment;
    const local = evaluateLocalRelyingParty(environment, this.config.get<string>('PASSKEY_LOCAL_ORIGIN'));
    if (local.state === 'invalid') {
      return { configured: false as const };
    }
    return evaluateRelyingParty(
      environment,
      this.config.get<string>('PASSKEY_RP_ID'),
      this.config.get<string>('PASSKEY_ORIGIN'),
    );
  }

  get isConfigured(): boolean {
    return this.status.configured;
  }

  /**
   * The relying party of a ceremony. `origin` is the browser origin of the ceremony (the `Origin` header of a begin,
   * the `origin` of the client data of a finish): it selects the local relying party (`PASSKEY_LOCAL_ORIGIN`) only
   * when it is exactly that origin; every other value, and none, selects the environment's relying party.
   */
  assertConfigured(origin?: string): RelyingParty {
    const main = this.relyingParty;
    if (origin !== undefined) {
      const local = evaluateLocalRelyingParty(this.environment, this.config.get<string>('PASSKEY_LOCAL_ORIGIN'));
      if (local.state === 'configured' && local.relyingParty.origin === origin) {
        return local.relyingParty;
      }
    }
    return main;
  }

  get relyingParty(): RelyingParty {
    const status = this.status;
    if (!status.configured) {
      throw walletError(503, 'PasskeyNotConfigured');
    }
    return { rpId: status.rpId, origin: status.origin };
  }
}
