import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { WalletNetwork, WalletNetworks } from '../config/wallet-networks';
import { sparkReceiveNetwork, sparkSendRequestNetwork } from './spark-networks';

function bodyField(context: ExecutionContext, name: string): unknown {
  const body: unknown = context.switchToHttp().getRequest<Request>().body;
  return body && typeof body === 'object' ? (body as Record<string, unknown>)[name] : undefined;
}

function refuseSwitchedOff(networks: WalletNetworks, network: WalletNetwork | undefined): true {
  if (network) {
    networks.assertSwitchedOn(network);
  }
  return true;
}

/**
 * Refuses `POST /v1/wallet/spark/receive` by its `method` while that network is switched off (`sparkAddress`: Spark,
 * `bolt11`: Lightning), 403 `WalletNetworkDisabled`. It runs after the session check and before the ValidationPipe, so
 * nothing is validated, stored or handed to the sync service. A method that names no network passes and gets the
 * answer it got before (400).
 */
@Injectable()
export class SparkReceiveNetworkGuard implements CanActivate {
  constructor(private readonly networks: WalletNetworks) {}

  canActivate(context: ExecutionContext): true {
    return refuseSwitchedOff(this.networks, sparkReceiveNetwork(bodyField(context, 'method')));
  }
}

/**
 * Refuses `POST /v1/wallet/spark/send` while the network of the send is switched off (a Spark address: Spark, a BOLT11
 * invoice or the `lookupId` of an LNURL lookup: Lightning), 403 `WalletNetworkDisabled`, in the same place as
 * `SparkReceiveNetworkGuard`. A destination that is neither passes and gets the answer it got before
 * (`SparkDestinationUnsupported`).
 */
@Injectable()
export class SparkSendNetworkGuard implements CanActivate {
  constructor(private readonly networks: WalletNetworks) {}

  canActivate(context: ExecutionContext): true {
    return refuseSwitchedOff(
      this.networks,
      sparkSendRequestNetwork({
        destination: bodyField(context, 'destination'),
        lookupId: bodyField(context, 'lookupId'),
      }),
    );
  }
}
