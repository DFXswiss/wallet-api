import { join, relative } from 'path';
import * as ts from 'typescript';

const ROOT = join(__dirname, '..');

// jest.spark.config.js: the tests of the other runs would fill the heap of the type checker.
describe('the type check of the Spark tests', () => {
  it('loads src/ and test/spark, and no test of another run', () => {
    const { transform } = jest.requireActual('../jest.spark.config.js');
    const [[, { tsconfig }]] = Object.values<[string, { tsconfig: string }]>(transform);
    const file = tsconfig.replace('<rootDir>', ROOT);
    const { config, error } = ts.readConfigFile(file, ts.sys.readFile);
    const { errors, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT, undefined, file);
    const files = fileNames.map((name) => relative(ROOT, name));

    expect([error, ...errors].filter(Boolean)).toEqual([]);
    expect(files).toEqual(expect.arrayContaining(['src/main.ts', 'test/spark/spark.db-spec.ts']));
    expect(files.filter((name) => !name.startsWith('src/') && !name.startsWith('test/spark/'))).toEqual([]);
  });
});
