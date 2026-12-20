import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMarkdown } from '../src/lib/markdown.mjs'
import { parseInlineSegments, parseMessageContent } from '../src/lib/messageContent.mjs'

const path = '/Users/me/Downloads/נספח ו׳ (2005)/תיק בניין 7/report.pdf'
const citation = `:codex-file-citation{path="${path}" purpose="output"}`
const text = (text) => ({ type: 'text', text })

test('a file citation is one named local link in both renderers, even before path resolution', () => {
  const value = `הכנתי את ${citation}.\nמוכן`
  const [paragraph] = parseMarkdown(value, { resolvePath: () => assert.fail('explicit paths need no guessing') })
  assert.deepEqual(paragraph.content, [
    text('הכנתי את '),
    { type: 'link', href: path, content: [text('report.pdf')] },
    text('.\nמוכן'),
  ])
  assert.deepEqual(parseInlineSegments(value), [
    text('הכנתי את '),
    { type: 'link', kind: 'file', path, label: 'report.pdf', href: 'file:///Users/me/Downloads/נספח%20ו׳%20(2005)/תיק%20בניין%207/report.pdf' },
    text('.\nמוכן'),
  ])
})

test('adjacent source and output citations preserve Windows separators and literal filename characters', () => {
  const windows = String.raw`C:\My docs\סיכום_[7] #1.pdf`
  const source = `:codex-file-citation{purpose="source" path="${windows}"}`
  const value = source + citation
  assert.deepEqual(parseMarkdown(value)[0].content, [
    { type: 'link', href: windows, content: [text('סיכום_[7] #1.pdf')] },
    { type: 'link', href: path, content: [text('report.pdf')] },
  ])
  assert.deepEqual(parseInlineSegments(value).map(node => node.path), [windows, path])
})

test('citation examples within inline or fenced code stay literal', () => {
  const example = '`' + citation + '`'
  assert.deepEqual(parseMarkdown(example)[0].content, [{ type: 'code', text: citation }])
  assert.deepEqual(parseInlineSegments(example), [text(example)])
  const fence = '```\n' + citation + '\n```'
  for (const parse of [parseMarkdown, parseMessageContent]) {
    assert.equal(parse(fence)[0].code.trim(), citation)
  }
})

test('malformed and non-local file citations stay literal', () => {
  for (const value of [
    citation.slice(0, -1), citation.replace('output', 'unknown'),
    ...['relative.pdf', 'javascript:run', '//host/share', 'https://example.org/a.pdf', ''].map(target => citation.replace(path, target)),
  ]) {
    assert.deepEqual(parseMarkdown(value)[0].content, [text(value)])
    assert.deepEqual(parseInlineSegments(value), [text(value)])
  }
})
