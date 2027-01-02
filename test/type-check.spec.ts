import { readFileSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';

const ROOT = join(__dirname, '..');

// `npm test` only transpiles (jest.config.js), so the light check Lint is the one that finds a type error in a test.
describe('the type check of the light checks', () => {
  it('runs in `npm run lint`, before the rules, and ends it when a type is wrong', () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

    expect(scripts.lint).toMatch(/^tsc --noEmit --incremental false && eslint /);
  });

  it('checks the types of every test that is only transpiled, and of all of src/', () => {
    const { config, error } = ts.readConfigFile(join(ROOT, 'tsconfig.json'), ts.sys.readFile);
    const { errors, fileNames, options } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
    const checked = new Set(fileNames.map((name) => relative(ROOT, name)));
    const written = ['src', 'test', 'simulators'].flatMap((dir) =>
      ts.sys.readDirectory(join(ROOT, dir), ['.ts'], ['**/node_modules']).map((name) => relative(ROOT, name)),
    );

    expect([error, ...errors].filter(Boolean)).toEqual([]);
    expect(options.noCheck).toBeUndefined();
    expect(written).toEqual(expect.arrayContaining(['src/main.ts', 'test/type-check.spec.ts']));
    expect(written.filter((name) => !checked.has(name))).toEqual([]);
  });
});
