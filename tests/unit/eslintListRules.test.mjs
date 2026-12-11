import path from 'node:path';
import * as url from 'node:url';
import {ESLint, RuleTester} from 'eslint';
import {describe, expect, it} from 'vitest';
import {MAX_LINE, plugin} from '../../tools/eslint-list-rules.mjs';

// tools/eslint-list-rules.mjs beside @stylistic/list-style (eslint.config.js): list-style alone joined
// any list onto one line, at any length (the editor fixes on save), and checked no spacing at the
// brackets of a list spanning lines, which array-bracket-spacing and object-curly-spacing had.

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
const tester = new RuleTester({languageOptions: {ecmaVersion: 'latest', sourceType: 'module'}});
const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../..');

const long = 'x'.repeat(50);

tester.run('list-wrap', plugin.rules['list-wrap'], {
  valid: [
    'const a = [1, 2, 3];',
    'const a = [\n  1,\n  2,\n];',
    // Only the last item spans lines: it may hug the bracket.
    'foo({a: 1, b() {\n  return 1;\n}});',
    'const a = [{\n  b: 1,\n}];',
    // One line already: list-style's, whatever its length.
    `const a = ['${long}', '${long}', '${long}'];`,
  ],
  invalid: [
    {
      code: `const a = {one: '${long}', two: '${long}',\n  three: 3};`,
      errors: [{messageId: 'long'}],
      output: `const a = {\none: '${long}', two: '${long}',\n  three: 3};`,
    },
    {
      code: 'const a = [1,\n  // two\n  2];',
      errors: [{messageId: 'comment'}],
      output: 'const a = [\n1,\n  // two\n  2];',
    },
    {
      code: 'const e = {a() {\n  return 1;\n}, b: 2};',
      errors: [{messageId: 'spans'}],
      output: 'const e = {\na() {\n  return 1;\n}, b: 2};',
    },
    {
      code: 'import {a, b,\n  c} from \'./x.mjs\';\nconst z = [{\n}, 2];',
      errors: [{messageId: 'spans'}],
      output: 'import {a, b,\n  c} from \'./x.mjs\';\nconst z = [\n{\n}, 2];',
    },
    {
      // 121 characters joined, the parenthesis counted.
      code: `const a = ['${'x'.repeat(98)}',\n  (1), 2];`,
      errors: [{messageId: 'long'}],
      output: `const a = [\n'${'x'.repeat(98)}',\n  (1), 2];`,
    },
    {
      // Its parentheses span the lines, not its node.
      code: 'const a = [0, (\n  1\n), 2];',
      errors: [{messageId: 'spans'}],
      output: 'const a = [\n0, (\n  1\n), 2];',
    },
    {
      // A comment right after the bracket stays: reported, not moved.
      code: 'const a = [/* c */ {\n}, 2];',
      errors: [{messageId: 'spans'}],
      output: null,
    },
  ],
});

tester.run('list-bracket-spacing', plugin.rules['list-bracket-spacing'], {
  valid: [
    'const a = [{\n  b: 1,\n}];',
    'const a = [ // a note\n  1,\n];',
    // One line: list-style's.
    'const a = [ 1 ];',
  ],
  invalid: [
    {
      code: 'const a = [ {\n  b: 1,\n} ];',
      errors: [{messageId: 'after'}, {messageId: 'before'}],
      output: 'const a = [{\n  b: 1,\n}];',
    },
    {
      code: 'foo({ a: 1, b() {\n}\n});',
      errors: [{messageId: 'after'}],
      output: 'foo({a: 1, b() {\n}\n});',
    },
    {
      code: 'import { a,\n  b } from \'./x.mjs\';',
      errors: [{messageId: 'after'}, {messageId: 'before'}],
      output: 'import {a,\n  b} from \'./x.mjs\';',
    },
  ],
});

describe('the repository\'s lint config, fixing as the editor does on save', () => {
  const fix = async (code) => {
    const [result] = await new ESLint({cwd: root, fix: true}).lintText(code, {filePath: path.join(root, 'tools/sample.mjs')});
    return {output: result.output ?? code, messages: result.messages};
  };

  it('puts a list too long for one line one item per line, instead of joining it', async () => {
    const {output, messages} = await fix(`export const a = {one: '${long}', two: '${long}',\n  three: 3};\n`);
    expect(messages).toEqual([]);
    expect(output).toBe(`export const a = {\n  one: '${long}',\n  two: '${long}',\n  three: 3,\n};\n`);
    expect(Math.max(...output.split('\n').map((line) => line.length))).toBeLessThanOrEqual(MAX_LINE);
  });

  it('wraps a long list whose comma starts a line, once comma-style has moved the comma back', async () => {
    const {output, messages} = await fix(`export const a = ['${'x'.repeat(103)}'\n  , 2];\n`);
    expect(messages).toEqual([]);
    expect(output).toBe(`export const a = [\n  '${'x'.repeat(103)}',\n  2,\n];\n`);
  });

  it('still joins a short list, and takes the spaces out of brackets as the old rules did', async () => {
    expect((await fix('export const a = {one: 1,\n  two: 2};\n')).output).toBe('export const a = {one: 1, two: 2};\n');
    expect((await fix('export const a = [ ];\nexport const b = [ {\n  c: 1,\n} ];\n')).output)
        .toBe('export const a = [];\nexport const b = [{\n  c: 1,\n}];\n');
  });
});
