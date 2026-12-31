import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';

const ROOT = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

function filesBelow(directory: string): string[] {
  return readdirSync(join(ROOT, directory), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
}

function compiled(config: string): string[] {
  const path = join(ROOT, config);
  const { config: json, error } = ts.readConfigFile(path, ts.sys.readFile);
  expect(error).toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(json, ts.sys, join(path, '..'), undefined, path);
  return parsed.fileNames.map((file) => relative(ROOT, file)).sort();
}

const importsOf = (file: string) =>
  ts.preProcessFile(read(file), true, true).importedFiles.map((imported) => imported.fileName);

// The EVM simulator is part of no Production build (docs/evm-foundation.md, section 5). Only its own image holds it, which
// the release workflows of `dev` and `stg` publish.
describe('the EVM simulator stays out of Production', () => {
  it('is not compiled by the default build and imported by nothing in src/', () => {
    expect(compiled('tsconfig.build.json').filter((file) => !file.startsWith('src/'))).toEqual([]);
    const importing = filesBelow('src')
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => importsOf(file).some((name) => /simulators\//.test(name)));
    expect(importing).toEqual([]);
  });

  it('is compiled by a configuration of its own, from shared code of src/evm and the registry alone', () => {
    expect(compiled('simulators/evm/tsconfig.json')).toEqual(
      filesBelow('simulators/evm')
        .filter((file) => file.endsWith('.ts'))
        .sort(),
    );
    const outside = filesBelow('simulators')
      .filter((file) => file.endsWith('.ts'))
      .flatMap(importsOf)
      .filter((name) => !name.startsWith('./'));
    // It opens no connection of its own: node:http serves, and node:crypto answers the handshake of a WebSocket.
    expect([...new Set(outside)].sort()).toEqual([
      '../../src/ens/keccak',
      '../../src/evm/evm-abi',
      '../../src/evm/evm-hex',
      '../../src/evm/evm-networks',
      '../../src/migrations/1799520000000-EvmAssets',
      '@noble/curves/secp256k1',
      'node:crypto',
      'node:fs',
      'node:http',
    ]);
  });

  it('takes the registry from a migration that loads nothing, for its image holds no typeorm', () => {
    const { outputText } = ts.transpileModule(read('src/migrations/1799520000000-EvmAssets.ts'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    expect(outputText).toContain('class EvmAssets1799520000000');
    expect(outputText).not.toContain('require(');
  });

  it('has a Dockerfile stage of its own, of which the released last stage holds nothing', () => {
    const stages = read('Dockerfile')
      .split(/^(?=FROM )/m)
      .filter((stage) => stage.startsWith('FROM '));
    expect(stages.map((stage) => stage.split('\n')[0])).toContain('FROM arm64v8/node:24.24.0-alpine AS evm-simulator');
    const released = stages[stages.length - 1];
    expect(released.split('\n')[0]).not.toContain(' AS ');
    expect(released).not.toMatch(/simulator/i);
  });

  it('is built by the workflows of Develop and Staging, and by nothing of Production', () => {
    for (const workflow of ['wallet-api-dev.yml', 'wallet-api-stg.yml']) {
      const text = read(`.github/workflows/${workflow}`);
      expect(text.match(/^\s*target: evm-simulator$/gm)).toHaveLength(1);
      expect(text).toContain('${{ env.IMAGE }}:evm-simulator-${{ github.sha }}');
      expect(text).toContain('--tag "${IMAGE}:evm-simulator-${TAG}" "${IMAGE}:evm-simulator-${HEAD_SHA}"');
    }
    expect(read('.github/workflows/wallet-api-prd.yml')).not.toMatch(/simulator|^\s*target:/im);
    expect(read('scripts/release-image.sh')).not.toMatch(/simulator/i);
  });
});
