// The module objects themselves, so the stubs reach every caller.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import dns = require('node:dns');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import http = require('node:http');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import https = require('node:https');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import net = require('node:net');
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as ts from 'typescript';
import { SPARK_NETWORK, SdkInstance, SdkUnsignedPackage, SparkSdkLoader } from '../../../../src/sync/spark/sdk-port';
import { SignBridge, SignJob, SignRefusedError, proxySigners } from '../../../../src/sync/spark/sign-bridge';
import { sparkBackendLoader } from '../../../../src/sync/spark/spark-backend';
import { decodeSparkValue, encodeSparkValue } from '../../../../src/sync/spark/spark-codec';
import { buildSparkSdk } from '../../../../src/sync/spark/spark-sdk-build';
import { SimulatedWallet, createSparkSimulator } from '../../../../src/sync/spark/simulator/spark-simulator';
import { NetworkGuard } from '../../../architecture/network-guard';
import { FakeDevice } from './fake-device';

const SIMULATOR_DIR = resolve(__dirname, '../../../../src/sync/spark/simulator');

/**
 * Every module the simulator loads at run time, from its entry, following relative imports that are not type-only;
 * returns the bare specifiers (packages and Node.js modules) they import, also by `require` or `import()`.
 */
function runtimeImports(entry: string): Set<string> {
  const seen = new Set<string>();
  const external = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) {
      return;
    }
    seen.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
    const take = (specifier: string) => {
      if (specifier.startsWith('.')) {
        visit(`${resolve(dirname(file), specifier)}.ts`);
      } else {
        external.add(specifier);
      }
    };
    const walk = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
        take((node.moduleSpecifier as ts.StringLiteral).text);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
        take((node.moduleSpecifier as ts.StringLiteral).text);
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        take(node.arguments[0].text);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  };
  visit(entry);
  return external;
}

describe('Spark simulator: no SDK, no network', () => {
  it('never imports the Breez SDK nor any network client; its only connection is pg to its own storage', () => {
    const imports = runtimeImports(join(SIMULATOR_DIR, 'spark-simulator.ts'));
    expect([...imports].sort()).toEqual([
      '@noble/curves/secp256k1',
      '@scure/base',
      'node:crypto',
      'node:fs/promises',
      'node:path',
      'pg',
    ]);
    expect([...imports].some((specifier) => specifier.includes('breez'))).toBe(false);
  });

  describe('a whole flow through the proxy signers, with net, http, https and dns stubbed to throw', () => {
    const guard = new NetworkGuard();
    const blocked = () => {
      throw new Error('network blocked by the simulator test');
    };
    let dir: string;
    const spies: jest.SpyInstance[] = [];

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'spark-simulator-offline-'));
      guard.install();
      spies.push(
        jest.spyOn(net, 'connect').mockImplementation(blocked),
        jest.spyOn(net, 'createConnection').mockImplementation(blocked),
        jest.spyOn(http, 'request').mockImplementation(blocked),
        jest.spyOn(http, 'get').mockImplementation(blocked),
        jest.spyOn(https, 'request').mockImplementation(blocked),
        jest.spyOn(https, 'get').mockImplementation(blocked),
        jest.spyOn(dns, 'lookup').mockImplementation(blocked),
        jest.spyOn(dns.promises, 'lookup').mockImplementation(blocked),
      );
    });

    afterAll(async () => {
      spies.forEach((spy) => spy.mockRestore());
      guard.uninstall();
      await rm(dir, { recursive: true, force: true });
    });

    /** The device behind wallet-api: every argument and answer goes through the wire format of the tables. */
    const wire = <T>(value: T): T => decodeSparkValue(JSON.parse(JSON.stringify(encodeSparkValue(value)))) as T;

    it('opens wallets, receives, funds, claims and sends without any connection, and refuses a register while lightningAddress is off', async () => {
      const importSdk = jest.fn();
      const simulator = createSparkSimulator({
        storage: { kind: 'directory', path: dir },
        faucet: { maxSats: 100_000, dailySats: 100_000 },
      });
      const loader = sparkBackendLoader(
        { kind: 'simulator', faucet: { maxSats: 100_000, dailySats: 100_000 } },
        'dev',
        new SparkSdkLoader(importSdk),
        simulator,
      );
      const requests: { account: string; job: string; signer: string; method: string }[] = [];
      const devices = new Map([
        ['account-a', new FakeDevice(1)],
        ['account-b', new FakeDevice(2)],
      ]);
      const bridge = {
        call: async (account: string, job: SignJob, signer: 'spark' | 'breez', method: string, args: unknown[]) => {
          requests.push({ account, job: job.job, signer, method });
          const device = devices.get(account) as FakeDevice;
          const answer = await (device.signer()[method] as (...rest: unknown[]) => Promise<unknown>)(...wire(args));
          return wire(answer);
        },
      } as unknown as SignBridge;
      let job: SignJob = { job: 'session', jobRef: null };
      const open = async (account: string): Promise<SdkInstance> => {
        const device = devices.get(account) as FakeDevice;
        const sdk = await buildSparkSdk(await loader.load(), {
          network: SPARK_NETWORK,
          storage: { kind: 'directory', path: dir },
          chain: {} as never,
          identityPublicKey: device.identity,
          signers: proxySigners(bridge, account, device.identity, () => job),
        });
        expect((await sdk.getInfo({ ensureSynced: false })).identityPubkey).toBe(device.identity);
        await sdk.updateUserSettings({ sparkPrivateModeEnabled: true });
        return sdk;
      };
      const a = await open('account-a');
      const b = await open('account-b');

      job = { job: 'receive', jobRef: 'r1' };
      await a.receivePayment({ paymentMethod: { type: 'bolt11Invoice', description: 'faucet', amountSats: 50_000 } });
      const address = (await b.receivePayment({ paymentMethod: { type: 'sparkAddress' } })).paymentRequest;
      job = { job: 'claim', jobRef: null };
      await a.syncWallet({});
      expect((await a.getInfo({})).balanceSats).toBe(50_000);

      job = { job: 'send', jobRef: 's1' };
      const prepareResponse = await a.prepareSendPayment({
        paymentRequest: { type: 'input', input: address },
        amount: 5_000n,
      });
      // The package goes into `spark_send_request` and comes back for the publish; the device signs its own copy.
      const unsigned = wire(await a.buildUnsignedTransferPackage({ prepareResponse }));
      const signature = wire(devices.get('account-a')?.signTransfer(unsigned as SdkUnsignedPackage));
      await a.publishSignedTransferPackage({ signedPackage: { unsigned, signature } });
      job = { job: 'claim', jobRef: null };
      await b.syncWallet({});
      expect((await b.getInfo({})).balanceSats).toBe(5_000);

      // While `lightningAddress` is off the SDK gets no LNURL domain (spark-sdk-build.ts), so a register fails before any
      // signature, as the SDK's does; and outside the job `address` the proxy forwards no `signMessage` (refused before
      // a sign request is written).
      await expect((a as SimulatedWallet).registerLightningAddress({ username: 'alice' })).rejects.toThrow(
        'lnurl server is not configured',
      );
      const proxy = proxySigners(bridge, 'account-a', devices.get('account-a')?.identity as string, () => job);
      await expect(
        (proxy.spark.signMessage as (message: Uint8Array) => Promise<unknown>)(new Uint8Array([1])),
      ).rejects.toBeInstanceOf(SignRefusedError);

      expect(requests).toEqual([
        { account: 'account-a', job: 'session', signer: 'spark', method: 'signAuthenticationChallenge' },
        { account: 'account-b', job: 'session', signer: 'spark', method: 'signAuthenticationChallenge' },
        { account: 'account-a', job: 'receive', signer: 'spark', method: 'prepareLightningReceive' },
        { account: 'account-a', job: 'claim', signer: 'spark', method: 'prepareClaim' },
        { account: 'account-b', job: 'claim', signer: 'spark', method: 'prepareClaim' },
      ]);
      expect(importSdk).not.toHaveBeenCalled();
      expect(guard.take()).toEqual([]);
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      await simulator.close();
    });
  });
});
