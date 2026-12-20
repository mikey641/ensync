import assert from 'node:assert/strict'
import test from 'node:test'
import { parseInline, parseMarkdown } from '../src/lib/markdown.mjs'
import { parseInlineSegments } from '../src/lib/messageContent.mjs'
import { directiveText } from '../src/lib/messageDirectives.mjs'
import { promptTitle } from '../src/lib/conversationTitle.mjs'
import { searchConversations } from '../src/lib/conversationSearch.mjs'

const title = 'אימתתי את קליטת שני הקבצים'
const status = `::browser-complete{title="${title}"}`
const path = '/Users/test/Downloads/תיק חשמל 7 - 20.12.2026/פנייה לוועדה (א)/Annex-2005.pdf'
const citation = `:codex-file-citation{path="${path}" purpose="output"}`
const file = { type: 'citation', label: 'Annex-2005.pdf', path }
const text = value => ({ type: 'text', text: value })

test('a file citation keeps its complete Hebrew path without a bare-path lookup', () => {
  const [block] = parseMarkdown(`הקובץ ${citation}.`, { resolvePath: () => assert.fail('unnecessary lookup') })
  assert.deepEqual(block.content, [text('הקובץ '), file, text('.')])
  const [link] = parseInlineSegments(citation)
  assert.equal(link.kind, 'file')
  assert.equal(link.label, file.label)
  assert.equal(link.path, path)
  assert.equal(decodeURIComponent(link.href), 'file://' + path)
})

test('source citations support Windows separators, legacy labels and page numbers', () => {
  const source = ':codex-file-citation[codex-file-citation]{purpose=source page_number="4" path="C:\\\\My Docs\\\\דוח.pdf"}'
  assert.deepEqual(parseInline(source), [
    { type: 'citation', label: 'דוח.pdf · p. 4', path: 'C:\\My Docs\\דוח.pdf' },
  ])
  assert.equal(parseInlineSegments(source)[0].href, 'file:///C:/My%20Docs/דוח.pdf')
})

test('browser completion titles work on their own, pasted inline and alongside Markdown', () => {
  assert.deepEqual(parseMarkdown(status), [{ type: 'paragraph', content: [text(title)] }])
  assert.deepEqual(parseInlineSegments(status), [{ type: 'status', text: title }])
  assert.deepEqual(parseInline(`**Done** ${status} · ${citation}`), [
    { type: 'strong', content: [text('Done')] }, text(` ${title} · `), file,
  ])
  assert.equal(directiveText(`also ${status} now.\n${status}  \n${citation}`), `also ${title} now.\n${title}  \n${file.label}`)
  assert.equal(directiveText(`::browser-complete{title="Read \\"A\\" &amp; B"} ${citation}`), `Read "A" & B ${file.label}`)
})

test('titles are inert text including links and HTML. Other metadata stays hidden', () => {
  const label = '[hello](https://example.com) <img src=x>'
  const source = `::tool-update{title='${label}' command="ignored"}`
  assert.deepEqual(parseInline(source), [text(label)])
  assert.deepEqual(parseInlineSegments(source), [{ type: 'status', text: label }])
  for (const invalid of ['https://example.com', '//server/share', 'javascript:alert(1)', 'relative.pdf']) {
    const value = `:codex-file-citation{path="${invalid}"}`
    assert.deepEqual(parseInline(value), [text(value)])
    assert.equal(parseInlineSegments(value).some(segment => segment.type === 'link'), false)
  }
})

test('code, escaped examples, missing attributes and unfinished directives survive verbatim', () => {
  for (const value of ['`' + status + '`', '```md\n' + citation + '\n```', '\\' + status,
    '::browser-complete{title="still typing', ':codex-file-citation{purpose="output"}', '::unknown{key=value}']) {
    assert.equal(directiveText(value), value)
  }
  assert.deepEqual(parseInline('`' + citation + '`'), [{ type: 'code', text: citation }])
  assert.equal(parseMarkdown('~~~\n' + status + '\n~~~')[0].code, status + '\n')
})

test('search and tab previews use visible labels without changing the stored transcript', () => {
  const message = { id: 'm', content: citation, notes: [{ text: status }] }
  const chat = { title: 'Test', messages: [message] }
  assert.equal(promptTitle(status), title)
  assert.equal(searchConversations([chat], 'Annex-2005.pdf אימתתי').length, 1)
  assert.equal(searchConversations([chat], 'browser-complete').length, 0)
  assert.equal(searchConversations([chat], 'Downloads').length, 0)
  assert.equal(message.content, citation)
  assert.equal(message.notes[0].text, status)
})
