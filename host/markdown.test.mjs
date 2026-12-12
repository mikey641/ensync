import assert from 'node:assert/strict'
import test from 'node:test'
import {
  parseInline as parseInlineModern,
  parseMarkdown as parseMarkdownModern,
  safeMarkdownHref,
  classifyLinkTarget,
} from '../src/lib/markdown.mjs'

// This file is an earlier, frozen generation of the markdown spec whose AST
// names children `inline` and uses `emphasis`/`strike`/`quote` node types with
// list items as plain block arrays. The module's canonical AST is the later
// generation (host/markdown-rendering.test.mjs and the renderer): `content`,
// `em`/`del`/`blockquote`, structured list items. The view conversion lives
// here at the spec boundary so the production module stays single-shaped.
function legacyInlineNodes(nodes) {
  return nodes.map((node) => {
    switch (node.type) {
      case 'strong': return { type: 'strong', inline: legacyInlineNodes(node.content) }
      case 'em': return { type: 'emphasis', inline: legacyInlineNodes(node.content) }
      case 'del': return { type: 'strike', inline: legacyInlineNodes(node.content) }
      case 'link': return { type: 'link', href: node.href, inline: legacyInlineNodes(node.content) }
      default: return node
    }
  })
}

function legacyBlock(block) {
  switch (block.type) {
    case 'paragraph':
      return { type: 'paragraph', inline: legacyInlineNodes(block.content) }
    case 'heading':
      return { type: 'heading', level: block.level, inline: legacyInlineNodes(block.content) }
    case 'table':
      return {
        type: 'table',
        align: block.align,
        header: block.header.map(legacyInlineNodes),
        rows: block.rows.map((row) => row.map(legacyInlineNodes)),
      }
    case 'list':
      return {
        type: 'list',
        ordered: block.ordered,
        start: block.start ?? 1,
        items: block.items.map((item) => [
          { type: 'paragraph', inline: legacyInlineNodes(item.content) },
          ...item.children.map(legacyBlock),
        ]),
      }
    case 'blockquote':
      return { type: 'quote', blocks: block.blocks.map(legacyBlock) }
    default:
      return block
  }
}

const parseInline = (value) => legacyInlineNodes(parseInlineModern(value))
const parseMarkdown = (value) => parseMarkdownModern(value).map(legacyBlock)

const text = (value) => ({ type: 'text', text: value })

test('inline parsing covers emphasis, code, strike, and links', () => {
  assert.deepEqual(parseInline('plain'), [text('plain')])
  assert.deepEqual(parseInline('a **bold** b'), [
    text('a '),
    { type: 'strong', inline: [text('bold')] },
    text(' b'),
  ])
  assert.deepEqual(parseInline('a *thin* b'), [
    text('a '),
    { type: 'emphasis', inline: [text('thin')] },
    text(' b'),
  ])
  assert.deepEqual(parseInline('use `npm test` now'), [
    text('use '),
    { type: 'code', text: 'npm test' },
    text(' now'),
  ])
  assert.deepEqual(parseInline('~~old~~'), [{ type: 'strike', inline: [text('old')] }])
  assert.deepEqual(parseInline('see [docs](https://x.dev/a)'), [
    text('see '),
    { type: 'link', href: 'https://x.dev/a', inline: [text('docs')] },
  ])
})

test('inline parsing leaves snake_case and escapes alone', () => {
  assert.deepEqual(parseInline('call some_long_name here'), [text('call some_long_name here')])
  assert.deepEqual(parseInline('literal \\*stars\\*'), [text('literal *stars*')])
  assert.deepEqual(parseInline('`a * b` stays'), [
    { type: 'code', text: 'a * b' },
    text(' stays'),
  ])
})

test('inline code wins over emphasis and nesting composes', () => {
  assert.deepEqual(parseInline('**bold `code` in**'), [
    {
      type: 'strong',
      inline: [text('bold '), { type: 'code', text: 'code' }, text(' in')],
    },
  ])
})

test('headings, rules, and paragraphs parse as blocks', () => {
  assert.deepEqual(parseMarkdown('# Title\n\nBody text.'), [
    { type: 'heading', level: 1, inline: [text('Title')] },
    { type: 'paragraph', inline: [text('Body text.')] },
  ])
  assert.deepEqual(parseMarkdown('### Deep'), [
    { type: 'heading', level: 3, inline: [text('Deep')] },
  ])
  assert.deepEqual(parseMarkdown('a\n\n---\n\nb'), [
    { type: 'paragraph', inline: [text('a')] },
    { type: 'rule' },
    { type: 'paragraph', inline: [text('b')] },
  ])
})

test('a hash without a space is not a heading', () => {
  assert.deepEqual(parseMarkdown('#nothashtag'), [
    { type: 'paragraph', inline: [text('#nothashtag')] },
  ])
})

test('GFM tables parse with alignment, header, and rows', () => {
  const source = [
    '| Name | Count | Note |',
    '| :--- | ----: | :--: |',
    '| a    | 1     | ok   |',
    '| b    | 2     | no   |',
  ].join('\n')

  assert.deepEqual(parseMarkdown(source), [
    {
      type: 'table',
      align: ['left', 'right', 'center'],
      header: [[text('Name')], [text('Count')], [text('Note')]],
      rows: [
        [[text('a')], [text('1')], [text('ok')]],
        [[text('b')], [text('2')], [text('no')]],
      ],
    },
  ])
})

test('tables keep inline formatting and honour escaped pipes', () => {
  const source = [
    'Col | Value',
    '--- | ---',
    '`x` | **y**',
    'a \\| b | c',
  ].join('\n')

  assert.deepEqual(parseMarkdown(source), [
    {
      type: 'table',
      align: [null, null],
      header: [[text('Col')], [text('Value')]],
      rows: [
        [[{ type: 'code', text: 'x' }], [{ type: 'strong', inline: [text('y')] }]],
        [[text('a | b')], [text('c')]],
      ],
    },
  ])
})

test('a pipe line without a delimiter row stays prose', () => {
  assert.deepEqual(parseMarkdown('a | b\nc | d'), [
    { type: 'paragraph', inline: [text('a | b\nc | d')] },
  ])
})

test('lists parse ordered and unordered items', () => {
  assert.deepEqual(parseMarkdown('- one\n- two'), [
    {
      type: 'list',
      ordered: false,
      start: 1,
      items: [
        [{ type: 'paragraph', inline: [text('one')] }],
        [{ type: 'paragraph', inline: [text('two')] }],
      ],
    },
  ])
  assert.deepEqual(parseMarkdown('3. three\n4. four'), [
    {
      type: 'list',
      ordered: true,
      start: 3,
      items: [
        [{ type: 'paragraph', inline: [text('three')] }],
        [{ type: 'paragraph', inline: [text('four')] }],
      ],
    },
  ])
})

test('nested lists parse recursively', () => {
  assert.deepEqual(parseMarkdown('- top\n  - inner'), [
    {
      type: 'list',
      ordered: false,
      start: 1,
      items: [
        [
          { type: 'paragraph', inline: [text('top')] },
          {
            type: 'list',
            ordered: false,
            start: 1,
            items: [[{ type: 'paragraph', inline: [text('inner')] }]],
          },
        ],
      ],
    },
  ])
})

test('blockquotes parse their contents recursively', () => {
  assert.deepEqual(parseMarkdown('> quoted **bold**'), [
    {
      type: 'quote',
      blocks: [
        {
          type: 'paragraph',
          inline: [text('quoted '), { type: 'strong', inline: [text('bold')] }],
        },
      ],
    },
  ])
})

test('paragraphs keep their internal newlines and split on blank lines', () => {
  assert.deepEqual(parseMarkdown('one\ntwo\n\nthree'), [
    { type: 'paragraph', inline: [text('one\ntwo')] },
    { type: 'paragraph', inline: [text('three')] },
  ])
})

test('only navigable link schemes survive sanitising', () => {
  assert.equal(safeMarkdownHref('https://x.dev/a'), 'https://x.dev/a')
  assert.equal(safeMarkdownHref('HTTP://x.dev'), 'HTTP://x.dev')
  assert.equal(safeMarkdownHref('mailto:a@b.dev'), 'mailto:a@b.dev')
  assert.equal(safeMarkdownHref('./relative/path'), './relative/path')
  assert.equal(safeMarkdownHref('#anchor'), '#anchor')

  assert.equal(safeMarkdownHref('javascript:alert(1)'), null)
  assert.equal(safeMarkdownHref('JavaScript:alert(1)'), null)
  assert.equal(safeMarkdownHref('java\nscript:alert(1)'), null)
  assert.equal(safeMarkdownHref(' javascript:alert(1)'), null)
  assert.equal(safeMarkdownHref('data:text/html,<script>'), null)
  assert.equal(safeMarkdownHref('//evil.dev'), null)
  assert.equal(safeMarkdownHref(''), null)
  assert.equal(safeMarkdownHref(null), null)
})

test('empty and blank input yields no blocks', () => {
  assert.deepEqual(parseMarkdown(''), [])
  assert.deepEqual(parseMarkdown('   \n\n'), [])
  assert.deepEqual(parseMarkdown(null), [])
})

test('a file URL keeps backslashes and unencoded characters in the folder name', () => {
  // The real Google Drive shared-drive folder is named "data (\\srv25) (F:)".
  // Agents write such links unencoded inside <…>; new URL() turned the
  // backslashes into "/" and the link pointed at a folder that does not exist.
  const folder = '/Users/me/Library/CloudStorage/GoogleDrive-x/Shared drives/data (\\\\srv25) (F:)/ישראל/13. v28b הדמיות AI (כמו EVOLVE)'
  assert.deepEqual(classifyLinkTarget(`file://${folder}`), { kind: 'file', path: folder })
  assert.deepEqual(classifyLinkTarget('file:///Users/me/My%20Folder/a.txt'), { kind: 'file', path: '/Users/me/My Folder/a.txt' })
  assert.deepEqual(classifyLinkTarget('file:///Users/me/50% off/a.txt'), { kind: 'file', path: '/Users/me/50% off/a.txt' })
  assert.deepEqual(classifyLinkTarget('file://localhost/Users/me/a.txt'), { kind: 'file', path: '/Users/me/a.txt' })
  assert.deepEqual(classifyLinkTarget('file:///C:/Users/me/a.txt'), { kind: 'file', path: 'C:/Users/me/a.txt' })

  const [paragraph] = parseMarkdownModern(`Folder link: [13. v28b](<file://${folder}>)`)
  const link = paragraph.content.find((node) => node.type === 'link')
  assert.deepEqual(classifyLinkTarget(link.href), { kind: 'file', path: folder })
})
