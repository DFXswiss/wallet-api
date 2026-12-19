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

// Every deployed server (Develop, Staging, Production) runs the Breez SDK on mainnet while Spark is on. The simulator
// is a test double under test/support/ that only the hermetic entrypoint and the Docker stage `e2e` reach.
describe('the default build holds no Spark simulator', () => {
  it('compiles src/ only: nothing of test/, no simulator, no hermetic entrypoint', () => {
    const files = buildFiles();
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((file) => !file.startsWith('src/'))).toEqual([]);
    expect(files.filter((file) => /simulator|hermetic/i.test(file))).toEqual([]);
    expect(files).toContain('src/sync/main.ts');
    expect(files).toContain('src/sync/spark/spark-module.ts');
  });

  it('has no simulator import and no backend switch in src/', () => {
    const offending: string[] = [];
    for (const file of sourceFiles(join(ROOT, 'src'))) {
      const name = relative(ROOT, file);
      for (const specifier of specifiers(file)) {
        if (/simulator|hermetic|(^|\/)test\//i.test(specifier)) {
          offending.push(`${name}: imports ${specifier}`);
        }
      }
      const text = readFileSync(file, 'utf8');
      for (const word of ['SPARK_BACKEND', 'readSparkBackend', 'sparkBackendLoader', 'guardMainnet', 'SPARK_SIMULATOR']) {
        if (text.includes(word)) {
          offending.push(`${name}: names ${word}`);
        }
      }
    }
    expect(offending).toEqual([]);
  });

  it('keeps the build configuration on src/: nest-cli.json and tsconfig.json reach nothing of test/', () => {
    const nest = JSON.parse(readFileSync(join(ROOT, 'nest-cli.json'), 'utf8'));
    expect(nest.sourceRoot).toBe('src');
    expect(JSON.stringify(nest)).not.toMatch(/test|simulator|hermetic/i);
    const build = JSON.parse(readFileSync(join(ROOT, 'tsconfig.build.json'), 'utf8'));
    expect(build.exclude).toContain('test');
    expect(build.include).toBeUndefined();
    expect(build.files).toBeUndefined();
    expect(readFileSync(join(ROOT, 'package.json'), 'utf8')).not.toMatch(/simulator|SPARK_BACKEND/);
  });
});
