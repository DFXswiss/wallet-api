import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';

const ROOT = resolve(__dirname, '../../..');

/** Every file the default build (`npm run build`: `nest build` with tsconfig.build.json) compiles. */
function buildFiles(): string[] {
  const path = join(ROOT, 'tsconfig.build.json');
  const { config, error } = ts.readConfigFile(path, ts.sys.readFile);
  expect(error).toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT, undefined, path);
  return parsed.fileNames.map((file) => relative(ROOT, file).split('\\').join('/'));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** The module specifiers a file names: imports, exports, `require` and `import()`. */
function specifiers(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const walk = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      found.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
}

// Every deployed server (Develop, Staging, Production) runs the Breez SDK on mainnet while Spark is on. The Spark
// simulator is a test double under test/support/ that only the hermetic entrypoint and the Docker stage `e2e` reach.
// The price simulator of Develop and Staging (docs/sync-service.md, "Price simulator") is the one simulator of src/: a
// formula for prices that knows nothing of Spark, reached by the prices module alone.
const PRICE_SIMULATOR = 'src/sync/prices/price-simulator.ts';
const PRICE_SIMULATOR_IMPORT = 'src/sync/prices/prices.module.ts: imports ./price-simulator';

describe('the default build holds no Spark simulator', () => {
  it('compiles src/ only: nothing of test/, no simulator but that of the prices, no hermetic entrypoint', () => {
    const files = buildFiles();
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((file) => !file.startsWith('src/'))).toEqual([]);
    expect(files.filter((file) => /simulator|hermetic/i.test(file))).toEqual([PRICE_SIMULATOR]);
    expect(specifiers(join(ROOT, PRICE_SIMULATOR)).sort()).toEqual([
      '../../config/environment',
      '../../prices/price-periods',
      './price-config',
    ]);
    expect(files).toContain('src/sync/main.ts');
    expect(files).toContain('src/sync/spark/spark-module.ts');
  });

  it('has no simulator import but that of the prices module and no backend switch in src/', () => {
    const offending: string[] = [];
    for (const file of sourceFiles(join(ROOT, 'src'))) {
      const name = relative(ROOT, file).split('\\').join('/');
      for (const specifier of specifiers(file)) {
        if (/simulator|hermetic|(^|\/)test\//i.test(specifier)) {
          offending.push(`${name}: imports ${specifier}`);
        }
      }
      const text = readFileSync(file, 'utf8');
      for (const word of [
        'SPARK_BACKEND',
        'readSparkBackend',
        'sparkBackendLoader',
        'guardMainnet',
        'SPARK_SIMULATOR',
      ]) {
        if (text.includes(word)) {
          offending.push(`${name}: names ${word}`);
        }
      }
    }
    expect(offending).toEqual([PRICE_SIMULATOR_IMPORT]);
  });

  it('releases the last Dockerfile stage, which holds nothing of the test stage e2e', () => {
    const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
    const stages = dockerfile.split(/^(?=FROM )/m).filter((stage) => stage.startsWith('FROM '));
    const released = stages[stages.length - 1];
    // The production image: unnamed, dist/ and the production dependencies, the entrypoint of wallet-api and `sync`.
    expect(released.split('\n')[0]).toBe('FROM arm64v8/node:24.24.0-alpine');
    expect(released).toContain('RUN npm ci --omit=dev\nCOPY --from=build /app/dist ./dist\n');
    expect(released).toContain('ENTRYPOINT ["/entrypoint.sh"]');
    expect(released).not.toMatch(/e2e|hermetic|simulator|test\//i);
    // The test image is a named stage before it, reached only by `docker build --target e2e`.
    expect(stages.map((stage) => stage.split('\n')[0])).toContain('FROM arm64v8/node:24.24.0-alpine AS e2e');
    expect(readFileSync(join(ROOT, 'docker/entrypoint.sh'), 'utf8')).not.toMatch(/hermetic|simulator|e2e/i);
    // Develop and Staging also build the image of the EVM simulator (test/evm/evm-simulator-build.spec.ts), which knows
    // nothing of Spark.
    for (const [workflow, targets] of [
      ['wallet-api-dev.yml', ['evm-simulator']],
      ['wallet-api-stg.yml', ['evm-simulator']],
      ['wallet-api-prd.yml', []],
    ] as const) {
      const text = readFileSync(join(ROOT, '.github/workflows', workflow), 'utf8');
      expect(text).toContain('docker/build-push-action@');
      expect([...text.matchAll(/^\s*target:\s*(\S+)/gm)].map((match) => match[1])).toEqual(targets);
      expect(targets.length > 0 ? text.replace(/evm[- ]simulator/gi, '') : text).not.toMatch(
        /e2e|hermetic|simulator/i,
      );
    }
  });

  it('keeps the build configuration on src/: nest-cli.json and tsconfig.json reach nothing of test/', () => {
    const nest = JSON.parse(readFileSync(join(ROOT, 'nest-cli.json'), 'utf8'));
    expect(nest.sourceRoot).toBe('src');
    expect(JSON.stringify(nest)).not.toMatch(/test|simulator|hermetic/i);
    const build = JSON.parse(readFileSync(join(ROOT, 'tsconfig.build.json'), 'utf8'));
    expect(build.exclude).toContain('test');
    expect(build.include).toBeUndefined();
    expect(build.files).toBeUndefined();
    expect(build.exclude).toContain('simulators');
    // Only lint and format name the directory of the EVM simulator.
    const { scripts, ...rest } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(JSON.stringify(rest)).not.toMatch(/simulator|SPARK_BACKEND/);
    const naming = Object.keys(scripts).filter((name) => /simulator|SPARK_BACKEND/.test(scripts[name]));
    expect(naming).toEqual(['lint', 'format', 'format:check']);
  });
});
