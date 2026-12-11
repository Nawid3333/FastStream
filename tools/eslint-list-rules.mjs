// @ts-check
// Two rules beside @stylistic/list-style for [] and {} lists (eslint.config.js). list-style puts a list
// on one line when its first item shares the opening bracket's line, at any length, and checks no
// spacing at the brackets of a list that spans lines. So:
// - list-wrap: a list that list-style would join although its line would pass MAX_LINE characters,
//   that has a comment between two items, or whose items do not all end on their own line (an item
//   before the last one spans lines) breaks after its opening bracket; list-style then puts its items
//   one per line. With the editor's fix on save, the two give that shape at once.
// - list-bracket-spacing: no space inside the brackets of a list spanning lines where a bracket shares
//   its line with the item beside it (`[{` ... `}]`), as array-bracket-spacing and
//   object-curly-spacing had it.

/** @typedef {import('eslint').Rule.RuleModule} RuleModule */
/** @typedef {import('eslint').Rule.Node} Node */
/** @typedef {import('eslint').SourceCode} SourceCode */
/** @typedef {import('eslint').AST.Token} Token */
/** @typedef {{items: Array<Node | null>, left: Token, right: Token}} List */

export const MAX_LINE = 120;

/** @typedef {{loc?: import('eslint').AST.SourceLocation | null}} Located */
/** @param {Located} a @param {Located} b */
const sameLine = (a, b) => a.loc?.end.line === b.loc?.start.line;
/** @param {Token | null} token @param {string} value */
const is = (token, value) => token?.type === 'Punctuator' && token.value === value;

/**
 * A [] or {} list's items and brackets, as list-style finds them; null for none.
 * @param {Node} node
 * @param {SourceCode} sourceCode
 * @return {?List}
 */
export function listParts(node, sourceCode) {
  /** @type {Array<Node | null>} */
  let items;
  switch (node.type) {
    case 'ArrayExpression':
    case 'ArrayPattern': {
      const left = sourceCode.getFirstToken(node);
      const right = sourceCode.getLastToken(node);
      if (!node.elements.length || !is(left, '[') || !is(right, ']')) return null;
      return {
        items: /** @type {Array<Node | null>} */ (node.elements),
        left: /** @type {Token} */ (left),
        right: /** @type {Token} */ (right),
      };
    }
    case 'ObjectExpression':
    case 'ObjectPattern':
      items = /** @type {Node[]} */ (node.properties);
      break;
    case 'ImportDeclaration':
      items = /** @type {Node[]} */ (node.specifiers.filter((s) => s.type === 'ImportSpecifier'));
      break;
    case 'ExportNamedDeclaration':
      if (node.declaration) return null;
      items = /** @type {Node[]} */ (node.specifiers);
      break;
    default:
      return null;
  }
  const first = items[0];
  if (!first) return null;
  const left = sourceCode.getTokenBefore(first);
  let right = sourceCode.getTokenAfter(/** @type {Node} */ (items[items.length - 1]));
  if (is(right, ',')) right = sourceCode.getTokenAfter(/** @type {Token} */ (right));
  if (!left || !right || !is(left, '{') || !is(right, '}')) return null;
  return {items, left, right};
}

/**
 * The token pairs list-style checks: bracket and first item, before each later item, last and bracket.
 * @param {SourceCode} sourceCode
 * @param {List} list
 * @return {Array<[Token, Token]>}
 */
function boundaries(sourceCode, {items, left, right}) {
  /** @type {Array<[Token, Token]>} */
  const pairs = [];
  const afterLeft = /** @type {Token} */ (sourceCode.getTokenAfter(left));
  pairs.push([left, afterLeft]);
  items.forEach((item, i) => {
    if (!item) return;
    const first = /** @type {Token} */ (sourceCode.getFirstToken(item));
    if (i === 0 && afterLeft === first) return;
    let prev = /** @type {Token} */ (sourceCode.getTokenBefore(first));
    while (prev !== left && is(prev, '(')) prev = /** @type {Token} */ (sourceCode.getTokenBefore(prev));
    pairs.push([prev, first]);
  });
  pairs.push([/** @type {Token} */ (sourceCode.getTokenBefore(right)), right]);
  return pairs;
}

/**
 * The longest line that joining these pairs makes (one space after a comma, none at the brackets, a
 * trailing comma gone, as comma-spacing and comma-dangle leave it).
 * @param {SourceCode} sourceCode
 * @param {List} list
 * @param {Array<[Token, Token]>} crossing
 */
function joinedLength(sourceCode, {left, right}, crossing) {
  const text = sourceCode.text;
  const lineStart = text.lastIndexOf('\n', left.range[0] - 1) + 1;
  let lineEnd = text.indexOf('\n', right.range[1]);
  if (lineEnd < 0) lineEnd = text.length;
  let result = '';
  let pos = lineStart;
  /** @type {number[]} */
  const joins = [];
  for (const [a, b] of crossing) {
    result += text.slice(pos, a.range[1]);
    if (b === right && is(a, ',')) result = result.slice(0, -1);
    joins.push(result.length);
    if (is(a, ',') && b !== right) result += ' ';
    // From the token after `a`: an item's opening parenthesis stays in the line.
    pos = /** @type {Token} */ (sourceCode.getTokenAfter(a)).range[0];
  }
  result += text.slice(pos, lineEnd);
  let longest = 0;
  let start = 0;
  for (const line of result.split('\n')) {
    const end = start + line.length;
    if (joins.some((j) => j >= start && j <= end)) longest = Math.max(longest, line.length);
    start = end + 1;
  }
  return longest;
}

const LISTS = [
  'ArrayExpression',
  'ArrayPattern',
  'ObjectExpression',
  'ObjectPattern',
  'ImportDeclaration',
  'ExportNamedDeclaration',
];

/**
 * Whether an item, with the parentheses around it, spans lines.
 * @param {SourceCode} sourceCode
 * @param {Node} item
 */
function spansLines(sourceCode, item) {
  let first = /** @type {Token} */ (sourceCode.getFirstToken(item));
  let last = /** @type {Token} */ (sourceCode.getLastToken(item));
  let before = sourceCode.getTokenBefore(first);
  let after = sourceCode.getTokenAfter(last);
  while (before && after && is(before, '(') && is(after, ')')) {
    first = before;
    last = after;
    before = sourceCode.getTokenBefore(first);
    after = sourceCode.getTokenAfter(last);
  }
  return first.loc.start.line !== last.loc.end.line;
}

/** @param {(node: Node) => void} visit */
const onLists = (visit) => Object.fromEntries(LISTS.map((type) => [type, visit]));

/** @type {RuleModule} */
const listWrap = {
  meta: {
    type: 'layout',
    fixable: 'whitespace',
    schema: [],
    messages: {
      long: `On one line this list would pass ${MAX_LINE} characters: a line break after its opening bracket, one item per line.`,
      comment: 'A comment between two items: a line break after the opening bracket, one item per line.',
      spans: 'An item before the last spans lines: a line break after the opening bracket, one item per line.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return onLists((node) => {
      const list = listParts(node, sourceCode);
      if (!list || sameLine(list.left, list.right)) return;
      const {items, left} = list;
      // list-style's test: the first item on a later line puts every item on its own line already.
      if (!sameLine(left, /** @type {Node | Token} */ (items[0] ?? sourceCode.getTokenAfter(left)))) return;
      const crossing = boundaries(sourceCode, list).filter(([a, b]) => !sameLine(a, b));
      const present = /** @type {Node[]} */ (items.filter(Boolean));
      /** @type {'long' | 'comment' | 'spans' | null} */
      let messageId = null;
      if (crossing.some(([a, b]) => sourceCode.commentsExistBetween(a, b))) messageId = 'comment';
      else if (present.slice(0, -1).some((item) => spansLines(sourceCode, item))) messageId = 'spans';
      else if (crossing.length && joinedLength(sourceCode, list, crossing) > MAX_LINE) messageId = 'long';
      if (!messageId) return;
      // A comment right after the bracket stays where it is: reported, not fixed.
      const after = sourceCode.getTokenAfter(left, {includeComments: true});
      const start = after && after.type !== 'Line' && after.type !== 'Block' ? after.range?.[0] : undefined;
      context.report({
        node,
        loc: left.loc,
        messageId,
        fix: start === undefined ? null : (fixer) => fixer.replaceTextRange([left.range[1], start], '\n'),
      });
    });
  },
};

/** @type {RuleModule} */
const listBracketSpacing = {
  meta: {
    type: 'layout',
    fixable: 'whitespace',
    schema: [],
    messages: {
      after: 'No space after \'{{bracket}}\'.',
      before: 'No space before \'{{bracket}}\'.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return onLists((node) => {
      const list = listParts(node, sourceCode);
      if (!list || sameLine(list.left, list.right)) return;
      const {left, right} = list;
      const first = /** @type {Token} */ (sourceCode.getTokenAfter(left));
      if (sameLine(left, first) && first.range[0] > left.range[1] && !sourceCode.commentsExistBetween(left, first)) {
        context.report({
          node,
          loc: left.loc,
          messageId: 'after',
          data: {bracket: left.value},
          fix: (fixer) => fixer.removeRange([left.range[1], first.range[0]]),
        });
      }
      const last = /** @type {Token} */ (sourceCode.getTokenBefore(right));
      if (sameLine(last, right) && right.range[0] > last.range[1] && !sourceCode.commentsExistBetween(last, right)) {
        context.report({
          node,
          loc: right.loc,
          messageId: 'before',
          data: {bracket: right.value},
          fix: (fixer) => fixer.removeRange([last.range[1], right.range[0]]),
        });
      }
    });
  },
};

export const plugin = {rules: {'list-wrap': listWrap, 'list-bracket-spacing': listBracketSpacing}};
