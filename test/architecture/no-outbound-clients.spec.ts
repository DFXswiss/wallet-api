import { builtinModules } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { KNOWN_CLIENT_PACKAGE_USERS, KNOWN_SOURCE_FINDINGS, compareWithKnown } from './known-violations';

/**
 * Architecture rule, docs/architecture-rule.md, rules 2 and 3, checked on the source: only the sync service
 * (`src/sync/`) may contain an HTTP, RPC, or socket client or start another program. Route, controller, and service
 * modules, and everything else under `src/`, may not:
 * - import a network client module (`node:http`, `node:https`, `node:http2`, `node:net` sockets, `node:tls`,
 *   `node:dgram`, `node:dns`, `undici`, `axios`, `ws`, an EVM client, ...) or a module that starts or reaches another
 *   program (`node:child_process`, `node:worker_threads`, `node:cluster`, `@nestjs/microservices`);
 * - import any other package or Node.js module that is not on the allow list below (packages that open no connection
 *   of their own): a provider SDK that no list names is caught as well;
 * - use a network global (`fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource`);
 * - import the sync service: endpoints and the sync service share only the database.
 *
 * Type-only imports are allowed: they create no client. So are the address helpers of `node:net` (`isIP`, `BlockList`,
 * ...), which open no connection.
 */

const ROOT = resolve(__dirname, '../..');
const SOURCE = join(ROOT, 'src');
const SYNC = join(SOURCE, 'sync');

const NETWORK_MODULES = new Set([
  'http',
  'https',
  'http2',
  'tls',
  'dgram',
  'dns',
  'dns/promises',
  'undici',
  'axios',
  '@nestjs/axios',
  'node-fetch',
  'cross-fetch',
  'isomorphic-fetch',
  'got',
  'ky',
  'superagent',
  'needle',
  'request',
  'ws',
  'isomorphic-ws',
  'socket.io-client',
  '@grpc/grpc-js',
  'ethers',
  'viem',
  'web3',
  'jayson',
  'child_process',
  'worker_threads',
  'cluster',
  '@nestjs/microservices',
]);

/**
 * Packages that code outside `src/sync/` may import: they open no connection of their own. The database connection of
 * `typeorm` and `@nestjs/typeorm` is the one the rule allows. A package added here needs the same review as a change of
 * the rule.
 */
const ALLOWED_PACKAGES = new Set([
  '@nestjs/common',
  '@nestjs/config',
  '@nestjs/core',
  '@nestjs/jwt',
  '@nestjs/swagger',
  '@nestjs/typeorm',
  // BIP-340 Schnorr verification and lift_x (pure computation, depends only on @noble/hashes): the Waystone regtest
  // experiment (src/waystone/p2mr.ts). Already a dependency of @scure/btc-signer and @scure/bip32.
  '@noble/curves',
  // Bech32m encoding (pure computation, no dependency): the P2MR address of the Waystone regtest experiment
  // (src/waystone/p2mr.ts). Already a dependency of @scure/btc-signer and @scure/bip32.
  '@scure/base',
  // BIP-32 key derivation (pure computation, depends only on @noble/curves, @noble/hashes, @scure/base): the
  // descriptor check of `POST descriptor` (src/bitcoin/chain/wallet-descriptor.ts, step 3).
  '@scure/bip32',
  '@scure/btc-signer',
  '@simplewebauthn/server',
  'class-validator',
  'dotenv',
  'express',
  // PDF writer of the transaction receipts (src/receipts/receipt-pdf.ts): pure computation in the process, depends only
  // on @pdf-lib/standard-fonts, @pdf-lib/upng, pako, and tslib; the receipts use the standard fonts, so no file, font,
  // or image is loaded or fetched (test/receipts/receipt-pdf.spec.ts renders with the network blocked).
  'pdf-lib',
  'reflect-metadata',
  'typeorm',
]);

/** Node.js modules that code outside `src/sync/` may import: they reach no other host or program. */
const ALLOWED_NODE_MODULES = new Set([
  'assert',
  'buffer',
  'crypto',
  'events',
  'fs',
  'fs/promises',
  'path',
  'stream',
  'string_decoder',
  'timers',
  'url',
  'util',
  'zlib',
]);

const NODE_MODULES = new Set(builtinModules);

/** The package name of a bare specifier: `@scope/name` or `name`, without a subpath. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** `node:net` exports that open no connection. */
const NET_ADDRESS_HELPERS = new Set(['isIP', 'isIPv4', 'isIPv6', 'BlockList', 'SocketAddress']);

const NETWORK_GLOBALS = new Set(['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']);

export type Finding = { file: string; line: number; finding: string };

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

function bareModule(specifier: string): string {
  return specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
}

function isInside(path: string, directory: string): boolean {
  const rel = relative(directory, path);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

/** The findings of one file outside `src/sync/`. */
export function checkFile(path: string, text = readFileSync(path, 'utf8')): Finding[] {
  const file = relative(ROOT, path);
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const findings: Finding[] = [];
  const report = (node: ts.Node, finding: string) =>
    findings.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, finding });

  const checkSpecifier = (node: ts.Node, specifier: string, importedNames: string[] | 'all') => {
    const module = bareModule(specifier);
    if (NETWORK_MODULES.has(module) || [...NETWORK_MODULES].some((name) => module.startsWith(`${name}/`))) {
      report(node, `imports the network client module '${specifier}'`);
      return;
    }
    if (module === 'net') {
      const clients = importedNames === 'all' ? ['*'] : importedNames.filter((name) => !NET_ADDRESS_HELPERS.has(name));
      if (clients.length > 0) {
        report(node, `imports socket functions from '${specifier}' (${clients.join(', ')})`);
      }
      return;
    }
    if (specifier.startsWith('.')) {
      const target = resolve(dirname(path), specifier);
      if (isInside(target, SYNC)) {
        report(
          node,
          `imports the sync service ('${specifier}'); endpoints and the sync service share only the database`,
        );
      }
      return;
    }
    if (specifier.startsWith('node:') || NODE_MODULES.has(module)) {
      if (!ALLOWED_NODE_MODULES.has(module)) {
        report(node, `imports the Node.js module '${specifier}', which is not on the allow list`);
      }
      return;
    }
    if (!ALLOWED_PACKAGES.has(packageName(specifier))) {
      report(
        node,
        `imports the package '${specifier}', which is not on the allow list of packages that open no connection`,
      );
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (!clause?.isTypeOnly) {
        const names: string[] = [];
        let all = Boolean(clause?.name) || !clause;
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          all = true;
        } else if (bindings && ts.isNamedImports(bindings)) {
          bindings.elements
            .filter((element) => !element.isTypeOnly)
            .forEach((element) => names.push((element.propertyName ?? element.name).text));
        }
        if (all || names.length > 0) {
          checkSpecifier(node, node.moduleSpecifier.text, all ? 'all' : names);
        }
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      if (ts.isStringLiteral(expression) && !node.isTypeOnly) {
        checkSpecifier(node, expression.text, 'all');
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) {
        checkSpecifier(node, node.moduleSpecifier.text, 'all');
      }
    } else if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamicImport) && first && ts.isStringLiteralLike(first)) {
        checkSpecifier(node, first.text, 'all');
      }
    }
    if (ts.isIdentifier(node) && NETWORK_GLOBALS.has(node.text) && isGlobalReference(node)) {
      report(node, `uses the network global '${node.text}'`);
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ['globalThis', 'global', 'window', 'self'].includes(node.expression.text) &&
      NETWORK_GLOBALS.has(node.name.text)
    ) {
      report(node, `uses the network global '${node.expression.text}.${node.name.text}'`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

/** An identifier that names the global itself, not a property, a declaration, a parameter, or a type. */
function isGlobalReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return false;
  }
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isQualifiedName(parent)) {
    return false;
  }
  return true;
}

/**
 * The modules of `src/` that a file uses, directly, by relative path: imports, re-exports (`export … from`), and
 * `import()` or `require` with a literal path. A re-export makes its importers users of the re-exported file.
 */
export function localImports(path: string, text = readFileSync(path, 'utf8')): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const add = (specifier: string) => {
    if (!specifier.startsWith('.')) {
      return;
    }
    const base = resolve(dirname(path), specifier);
    const candidate = [`${base}.ts`, join(base, 'index.ts')].find((file) => {
      try {
        readFileSync(file);
        return true;
      } catch {
        return false;
      }
    });
    if (candidate) {
      imports.push(candidate);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      add(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly
    ) {
      add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (
        (isRequire || node.expression.kind === ts.SyntaxKind.ImportKeyword) &&
        first &&
        ts.isStringLiteralLike(first)
      ) {
        add(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}

describe('architecture rule: only the sync service holds a network client', () => {
  const files = sourceFiles(SOURCE).filter((path) => !isInside(path, SYNC));

  // Today's findings are listed in known-violations.ts; a new one fails, and so does a listed one that is gone.
  it('finds no HTTP, RPC, or socket client outside src/sync except the known ones', () => {
    const findings = files.flatMap((path) => checkFile(path)).map((item) => `${item.file} ${item.finding}`);
    expect(compareWithKnown(findings, KNOWN_SOURCE_FINDINGS)).toEqual({ newViolations: [], fixedButStillListed: [] });
  });

  // A client is often injected (an interface and a token in one file, the implementation in another), so a module can
  // use it without importing the file that opens the connection. The directory of such a file is therefore a client
  // package as a whole, and importing any of its files counts.
  it('lets no module outside a client package import one, and no controller reach one', () => {
    const clientPackages = new Set(files.filter((path) => checkFile(path).length > 0).map((path) => dirname(path)));
    const inClientPackage = (path: string) => clientPackages.has(dirname(path));
    const importers = files
      .filter((path) => !inClientPackage(path))
      .flatMap((path) =>
        localImports(path)
          .filter(inClientPackage)
          .map((target) => `${relative(ROOT, path)} imports ${relative(ROOT, target)}`),
      );

    const reaches = new Map<string, string | null>();
    const via = (path: string, seen: Set<string>): string | null => {
      if (reaches.has(path)) {
        return reaches.get(path) as string | null;
      }
      if (inClientPackage(path)) {
        return path;
      }
      if (seen.has(path)) {
        return null;
      }
      seen.add(path);
      const found = localImports(path)
        .filter((target) => !isInside(target, SYNC))
        .map((target) => via(target, seen))
        .find((result) => result !== null);
      reaches.set(path, found ?? null);
      return found ?? null;
    };
    const controllers = files
      .filter((path) => path.endsWith('.controller.ts'))
      .map((path) => ({ path, client: via(path, new Set()) }))
      .filter((entry) => entry.client !== null)
      .map((entry) => `${relative(ROOT, entry.path)} reaches ${relative(ROOT, entry.client as string)}`);

    expect(compareWithKnown([...importers, ...controllers], KNOWN_CLIENT_PACKAGE_USERS)).toEqual({
      newViolations: [],
      fixedButStillListed: [],
    });
  });
});

describe('the source check itself', () => {
  const file = join(SOURCE, 'example', 'example.service.ts');
  const findings = (text: string) => checkFile(file, text).map((item) => item.finding);

  it.each([
    ["import { request } from 'node:https';", "imports the network client module 'node:https'"],
    ["import * as http from 'http';", "imports the network client module 'http'"],
    ["import axios from 'axios';", "imports the network client module 'axios'"],
    ["import { WebSocket } from 'ws';", "imports the network client module 'ws'"],
    ["import { lookup } from 'node:dns/promises';", "imports the network client module 'node:dns/promises'"],
    ["import { connect } from 'node:net';", "imports socket functions from 'node:net' (connect)"],
    ["const tls = require('node:tls');", "imports the network client module 'node:tls'"],
    ["const x = await import('undici');", "imports the network client module 'undici'"],
    [
      "import { EsploraSync } from '../sync/esplora.sync';",
      "imports the sync service ('../sync/esplora.sync'); endpoints and the sync service share only the database",
    ],
    ['await fetch(url);', "uses the network global 'fetch'"],
    ['new WebSocket(url);', "uses the network global 'WebSocket'"],
    ['await globalThis.fetch(url);', "uses the network global 'globalThis.fetch'"],
    ["import { spawn } from 'node:child_process';", "imports the network client module 'node:child_process'"],
    ["import { Worker } from 'worker_threads';", "imports the network client module 'worker_threads'"],
    ["import cluster from 'node:cluster';", "imports the network client module 'node:cluster'"],
    [
      "import { ClientProxyFactory } from '@nestjs/microservices';",
      "imports the network client module '@nestjs/microservices'",
    ],
    [
      "import Stripe from 'stripe';",
      "imports the package 'stripe', which is not on the allow list of packages that open no connection",
    ],
    [
      "const sdk = await import('@some-provider/sdk/client');",
      "imports the package '@some-provider/sdk/client', which is not on the allow list of packages that open no connection",
    ],
    ["import { createSocket } from 'node:os';", "imports the Node.js module 'node:os', which is not on the allow list"],
  ])('reports %s', (text, finding) => {
    expect(findings(text)).toContain(finding);
  });

  it.each([
    "import type { IncomingMessage } from 'node:http';",
    "import { isIP, BlockList } from 'node:net';",
    "import { type Agent } from 'node:https';",
    'this.safeFetch.fetch(url);',
    'const value = { fetch: 1 };',
    "import { Repository } from 'typeorm';",
    "import { Injectable } from '@nestjs/common';",
    "import { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';",
    "import { randomUUID } from 'node:crypto';",
    "import { readFile } from 'node:fs/promises';",
    "import type { Stripe } from 'stripe';",
  ])('accepts %s', (text) => {
    expect(findings(text)).toEqual([]);
  });
});

describe('the module graph of the source check', () => {
  const file = (name: string) => join(SOURCE, 'outbound', name);
  const existing = join(SOURCE, 'outbound', 'outbound.module.ts');

  it.each([
    ["export * from './outbound.module';", 're-export'],
    ["export { OutboundModule } from './outbound.module';", 'named re-export'],
    ["const m = await import('./outbound.module');", 'dynamic import()'],
    ["const m = require('./outbound.module');", 'require'],
    ["import { OutboundModule } from './outbound.module';", 'import'],
  ])('follows %s (%s)', (text) => {
    expect(localImports(file('example.ts'), text)).toEqual([existing]);
  });

  it('does not follow a type-only re-export', () => {
    expect(localImports(file('example.ts'), "export type { OutboundModule } from './outbound.module';")).toEqual([]);
  });
});
