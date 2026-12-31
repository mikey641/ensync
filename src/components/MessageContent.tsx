import { createElement, Fragment, useEffect, useId, useMemo, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronUp, Copy } from 'lucide-react'
import { createBidiCursor, linkLabelDirection, linkOnlyLineDirection } from '../lib/bidiText.mjs'
import type { BidiCursor, BidiDirection } from '../lib/bidiText.mjs'
import { directiveText } from '../lib/messageDirectives.mjs'
import { classifyLinkTarget, filePathFromText, parseMarkdown } from '../lib/markdown.mjs'
import type { InlineNode, MarkdownBlock } from '../lib/markdown.mjs'
import {
  isLongMessageContent,
  parseInline,
  parseInlineSegments,
  parseMessageContent,
} from '../lib/messageContent.mjs'
import type {
  MessageContentBlock,
  MessageInlineLink,
  MessageInlineNode,
  MessageTableAlignment,
} from '../lib/messageContent.mjs'
import './MessageContent.css'

const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const
const CELL_ALIGNMENT = { left: 'start', center: 'center', right: 'end' } as const

/**
 * Renders prose with every opposite-direction phrase wrapped in `<bdi>`, so a
 * Hebrew title inside an English sentence cannot drag the quote, price, or
 * count beside it into the middle of the phrase. The text itself is untouched:
 * a message still copies exactly as the agent wrote it. Blocks that mix nothing
 * render as the plain string they always did.
 */
function renderDirectional(text: string, cursor: BidiCursor): ReactNode {
  const runs = cursor.split(text)
  if (runs.length === 1 && !runs[0].isolate) return runs[0].text
  return runs.map((run, key) => (run.isolate
    ? <bdi key={key}>{run.text}</bdi>
    : <Fragment key={key}>{run.text}</Fragment>))
}

function CodeBlock({ code, language }: { code: string; language: string | null }) {
  const [copied, setCopied] = useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_500)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="message-code-block">
      <div className="message-code-block__header">
        <span>{language ?? 'code'}</span>
        <button type="button" onClick={copy} aria-label={copied ? 'Code copied' : 'Copy code'}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre dir="ltr"><code>{code}</code></pre>
    </div>
  )
}

// --- Rich Markdown rendering (used when a project path is available) --------

const NO_PATH_LENGTHS: ReadonlyMap<string, number> = new Map()

/**
 * File links show the item in Finder instead of opening it. Builds without the
 * native reveal bridge open the containing folder instead.
 */
function revealInFinder(path: string, projectPath: string | null) {
  const desktop = window.ensyncDesktop
  if (typeof desktop?.revealPath === 'function') return desktop.revealPath({ path, projectPath })
  const withoutLine = path.replace(/:\d+(?::\d+)?$/, '')
  const slash = withoutLine.lastIndexOf('/')
  const folder = slash > 0 ? withoutLine.slice(0, slash) : slash === 0 ? '/' : '.'
  return desktop?.openPath?.({ path: folder === '.' && projectPath ? projectPath : folder, projectPath })
}

function canOpenNatively() {
  return typeof window.ensyncDesktop?.openPath === 'function'
}

function FileChip({ display, displayDirection = 'ltr', path, line, projectPath }: {
  display: string
  displayDirection?: BidiDirection
  path: string
  line: number | null
  projectPath?: string | null
}) {
  const [failed, setFailed] = useState(false)

  const open = async () => {
    let ok: boolean
    try {
      void line
      const result = await revealInFinder(path, projectPath ?? null)
      ok = result?.ok === true
    } catch {
      ok = false
    }
    if (!ok) {
      setFailed(true)
      window.setTimeout(() => setFailed(false), 3_000)
    }
  }

  return (
    <button
      type="button"
      className={failed ? 'message-file-chip message-file-chip--failed' : 'message-file-chip'}
      onClick={open}
      title={failed ? "Couldn't open" : `Open ${path}`}
    >
      <code dir={displayDirection}>{display}</code>
      {failed && <span className="message-file-chip__error" role="status">Couldn't open</span>}
    </button>
  )
}

function inlineText(nodes: InlineNode[]): string {
  return nodes.map((node) => {
    if (node.type === 'text' || node.type === 'code') return node.text
    if (node.type === 'image') return node.alt
    if (node.type === 'path') return node.path
    if (node.type === 'citation') return node.label
    return inlineText(node.content)
  }).join('')
}

function renderInline(nodes: InlineNode[], projectPath: string | null | undefined, cursor: BidiCursor): ReactNode[] {
  return nodes.map((node, key) => {
    switch (node.type) {
      case 'text':
        return <Fragment key={key}>{renderDirectional(node.text, cursor)}</Fragment>
      case 'strong':
        return <strong key={key}>{renderInline(node.content, projectPath, cursor)}</strong>
      case 'em':
        return <em key={key}>{renderInline(node.content, projectPath, cursor)}</em>
      case 'del':
        return <del key={key}>{renderInline(node.content, projectPath, cursor)}</del>
      case 'code': {
        const file = filePathFromText(node.text)
        if (file && canOpenNatively() && (file.path.startsWith('/') || file.path.startsWith('~') || Boolean(projectPath))) {
          return <FileChip key={key} display={node.text} path={file.path} line={file.line} projectPath={projectPath} />
        }
        return <code key={key} className="message-inline-code" dir="ltr">{node.text}</code>
      }
      case 'link': {
        const target = classifyLinkTarget(node.href)
        if (target.kind === 'external') {
          return <a key={key} href={target.url} target="_blank" rel="noreferrer">{renderInline(node.content, projectPath, cursor)}</a>
        }
        if (target.kind === 'file' && canOpenNatively()) {
          const file = filePathFromText(target.path) ?? { path: target.path, line: null }
          const label = inlineText(node.content) || target.path
          return <FileChip key={key} display={label} displayDirection={linkLabelDirection(label)} path={file.path} line={file.line} projectPath={projectPath} />
        }
        return <span key={key}>{renderInline(node.content, projectPath, cursor)}</span>
      }
      case 'path':
        return <FileChip key={key} display={node.path} path={node.path} line={null} projectPath={projectPath} />
      case 'citation':
        return canOpenNatively()
          ? <FileChip key={key} display={node.label} path={node.path} line={null} projectPath={projectPath} />
          : <code key={key} className="message-inline-code" dir="ltr">{node.label}</code>
      case 'image': {
        const target = classifyLinkTarget(node.src)
        if (target.kind === 'external' && !/^mailto:/i.test(target.url)) {
          return <img key={key} className="message-content__image" src={target.url} alt={node.alt} loading="lazy" />
        }
        if (target.kind === 'file' && canOpenNatively()) {
          const file = filePathFromText(target.path) ?? { path: target.path, line: null }
          return <FileChip key={key} display={node.alt || target.path} path={file.path} line={file.line} projectPath={projectPath} />
        }
        return node.alt
      }
    }
  })
}

type LinkOnlyLineProps = { dir?: 'rtl'; 'data-link-only-line'?: true }

function linkOnlyLineProps(prose: string, labels: string[]): LinkOnlyLineProps {
  return linkOnlyLineDirection(prose, labels) ? { dir: 'rtl', 'data-link-only-line': true } : {}
}

/** Overrides `dir="auto"` for a block whose only words are file link labels. */
function lineDirection(nodes: InlineNode[]): LinkOnlyLineProps {
  const labels: string[] = []
  const proseOf = (list: InlineNode[]): string => list.map((node) => {
    if (node.type === 'text') return node.text
    if (node.type === 'link') {
      if (classifyLinkTarget(node.href).kind !== 'file') return proseOf(node.content)
      labels.push(inlineText(node.content))
      return ''
    }
    if (node.type === 'strong' || node.type === 'em' || node.type === 'del') return proseOf(node.content)
    return ''
  }).join('')
  return linkOnlyLineProps(proseOf(nodes), labels)
}

/** The same override for the structured renderer's unparsed block text. */
function textLineDirection(text: string): LinkOnlyLineProps {
  const labels: string[] = []
  const prose = parseInlineSegments(text).map((segment) => {
    if (segment.type !== 'link') return segment.text
    if (segment.kind !== 'file') return segment.label
    labels.push(segment.label)
    return ''
  }).join('')
  return linkOnlyLineProps(prose, labels)
}

/** Every block is its own bidi paragraph, so each one starts a fresh cursor. */
function renderBlockInline(nodes: InlineNode[], projectPath: string | null | undefined): ReactNode[] {
  return renderInline(nodes, projectPath, createBidiCursor())
}

function renderMarkdownBlocks(blocks: MarkdownBlock[], projectPath: string | null | undefined): ReactNode[] {
  return blocks.map((block, key) => {
    switch (block.type) {
      case 'paragraph':
        return <p key={key} dir="auto" {...lineDirection(block.content)}>{renderBlockInline(block.content, projectPath)}</p>
      case 'heading': {
        const Tag = HEADING_TAGS[block.level - 1] ?? 'h6'
        return <Tag key={key} dir="auto" {...lineDirection(block.content)}>{renderBlockInline(block.content, projectPath)}</Tag>
      }
      case 'code':
        return <CodeBlock key={key} code={block.code} language={block.language} />
      case 'rule':
        return <hr key={key} />
      case 'blockquote':
        return <blockquote key={key} dir="auto">{renderMarkdownBlocks(block.blocks, projectPath)}</blockquote>
      case 'list': {
        const items = block.items.map((item, itemKey) => (
          <li key={itemKey} dir="auto" {...lineDirection(item.content)}>
            {renderBlockInline(item.content, projectPath)}
            {item.children.length > 0 && renderMarkdownBlocks(item.children, projectPath)}
          </li>
        ))
        return block.ordered
          ? <ol key={key} start={block.start ?? undefined}>{items}</ol>
          : <ul key={key}>{items}</ul>
      }
      case 'table': {
        const alignStyle = (column: number): CSSProperties | undefined => {
          const align = block.align[column]
          return align ? { textAlign: align } : undefined
        }
        return (
          <div key={key} className="message-content__table">
            <table>
              <thead>
                <tr>
                  {block.header.map((cell, column) => (
                    <th key={column} dir="auto" {...lineDirection(cell)} style={alignStyle(column)}>{renderBlockInline(cell, projectPath)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowKey) => (
                  <tr key={rowKey}>
                    {row.map((cell, column) => (
                      <td key={column} dir="auto" {...lineDirection(cell)} style={alignStyle(column)}>{renderBlockInline(cell, projectPath)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
    }
  })
}

// --- Structured rendering (default conversation mode) -----------------------

function renderInlineLink(segment: MessageInlineLink, cursor: BidiCursor, key: number, onOpenFile?: (path: string) => void): ReactNode {
  if (segment.kind === 'file') {
    // A local path cannot navigate the workspace origin. Ensync displays the
    // file itself, and falls back to the native shell only where no viewer is
    // wired up. Browser mode without either keeps the plain file href.
    const openFile = (event: MouseEvent<HTMLAnchorElement>) => {
      if (onOpenFile) {
        event.preventDefault()
        onOpenFile(segment.path)
        return
      }

      if (typeof window.ensyncDesktop?.openPath !== 'function') {
        const openLocalFile = window.ensyncDesktop?.openLocalFile
        if (typeof openLocalFile !== 'function') return
        event.preventDefault()
        void openLocalFile(segment.path)
        return
      }
      event.preventDefault()
      void revealInFinder(segment.path, null)
    }

    // A file link is already direction-isolated by its own dir, so its label
    // stays outside the surrounding line's bidi run.
    return (
      <a key={key} className="message-link" href={segment.href} title={segment.path} onClick={openFile} dir={linkLabelDirection(segment.label)}>
        {segment.label}
      </a>
    )
  }

  return (
    <a key={key} className="message-link" href={segment.href} title={segment.href} target="_blank" rel="noreferrer">
      {renderDirectional(segment.label, cursor)}
    </a>
  )
}

function renderMessageInline(nodes: MessageInlineNode[], cursor: BidiCursor): ReactNode[] {
  return nodes.map((node, position) => {
    switch (node.type) {
      case 'text':
        return <Fragment key={position}>{renderDirectional(node.text, cursor)}</Fragment>
      case 'code':
        return <code key={position} className="message-inline-code" dir="ltr">{node.text}</code>
      case 'link':
        return (
          <a key={position} className="message-link" href={node.href} target="_blank" rel="noreferrer">
            {renderMessageInline(node.children, cursor)}
          </a>
        )
      case 'strong':
        return <strong key={position}>{renderMessageInline(node.children, cursor)}</strong>
      case 'em':
        return <em key={position}>{renderMessageInline(node.children, cursor)}</em>
      default:
        return <s key={position}>{renderMessageInline(node.children, cursor)}</s>
    }
  })
}

/**
 * Renders one block's prose. The runs are resolved as the block is built rather
 * than inside child components, so the cursor always sees the line in the order
 * it is written.
 */
function renderInlineText(text: string, onOpenFile?: (path: string) => void): ReactNode {
  const cursor = createBidiCursor()
  const segments = parseInlineSegments(text)
  if (segments.some((segment) => segment.type !== 'text')) {
    return segments.map((segment, position) => {
      if (segment.type === 'link') return renderInlineLink(segment, cursor, position, onOpenFile)
      return <Fragment key={position}>{segment.type === 'status'
        ? renderDirectional(segment.text, cursor)
        : renderMessageInline(parseInline(segment.text), cursor)}</Fragment>
    })
  }
  return renderMessageInline(parseInline(text), cursor)
}

/** True when prose carries inline Markdown or links the plain path would lose. */
function hasInlineMarkup(text: string): boolean {
  const nodes = parseInline(text)
  if (nodes.length !== 1 || nodes[0].type !== 'text' || nodes[0].text !== text) return true
  return parseInlineSegments(text).some((segment) => segment.type !== 'text')
}

function StructuredTable({ header, alignments, rows, onOpenFile }: {
  header: string[]
  alignments: MessageTableAlignment[]
  rows: string[][]
  onOpenFile?: (path: string) => void
}) {
  const align = (column: number) => CELL_ALIGNMENT[alignments[column] ?? 'left']

  return (
    <div className="message-table" role="region" aria-label="Table" tabIndex={0}>
      <table>
        <thead>
          <tr>
            {header.map((cell, index) => (
              <th key={index} scope="col" dir="auto" {...textLineDirection(cell)} style={{ textAlign: align(index) }}>
                {renderInlineText(cell, onOpenFile)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, index) => (
                <td key={index} dir="auto" {...textLineDirection(cell)} style={{ textAlign: align(index) }}>
                  {renderInlineText(cell, onOpenFile)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** A single-paragraph item renders inline so tight lists keep their rhythm. */
function StructuredListItem({ blocks, onOpenFile }: {
  blocks: MessageContentBlock[]
  onOpenFile?: (path: string) => void
}) {
  if (blocks.length === 1 && blocks[0].type === 'paragraph') {
    return <li dir="auto" {...textLineDirection(blocks[0].text)}>{renderInlineText(blocks[0].text, onOpenFile)}</li>
  }
  return <li dir="auto"><StructuredBlocks blocks={blocks} onOpenFile={onOpenFile} /></li>
}

function StructuredBlocks({ blocks, onOpenFile }: {
  blocks: MessageContentBlock[]
  onOpenFile?: (path: string) => void
}) {
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.type) {
          case 'code':
            return <CodeBlock key={index} code={block.code} language={block.language} />
          case 'heading':
            return createElement(
              HEADING_TAGS[Math.min(6, Math.max(1, block.level)) - 1] ?? 'h6',
              { key: index, className: 'message-heading', dir: 'auto', ...textLineDirection(block.text) },
              renderInlineText(block.text, onOpenFile),
            )
          case 'rule':
            return <hr key={index} className="message-rule" />
          case 'quote':
            return (
              <blockquote key={index} className="message-quote">
                <StructuredBlocks blocks={block.blocks} onOpenFile={onOpenFile} />
              </blockquote>
            )
          case 'list': {
            const items = block.items.map((item, position) => (
              <StructuredListItem key={position} blocks={item} onOpenFile={onOpenFile} />
            ))
            return block.ordered
              ? <ol key={index} className="message-list" start={block.start ?? 1}>{items}</ol>
              : <ul key={index} className="message-list">{items}</ul>
          }
          case 'table':
            return (
              <StructuredTable
                key={index}
                header={block.header}
                alignments={block.alignments}
                rows={block.rows}
                onOpenFile={onOpenFile}
              />
            )
          default: {
            if (!hasInlineMarkup(block.text)) {
              return <p key={index} dir="auto">{renderDirectional(block.text, createBidiCursor())}</p>
            }
            return <p key={index} dir="auto" {...textLineDirection(block.text)}>{renderInlineText(block.text, onOpenFile)}</p>
          }
        }
      })}
    </>
  )
}

// --- Component ---------------------------------------------------------------

export function MessageContent({ content, collapsible = false, projectPath, onOpenFile }: {
  content: string
  collapsible?: boolean
  projectPath?: string | null
  onOpenFile?: (path: string) => void
}) {
  const richMarkdown = projectPath !== undefined && projectPath !== null
  const blocks = useMemo(() => parseMessageContent(content), [content])
  // Paths written bare in prose can contain spaces, so only the disk knows
  // where one ends. The first parse collects the candidates, the native shell
  // answers how much of each exists, and the second parse turns those into
  // chips. Unanswered candidates stay the plain text they were written as.
  const [pathLengths, setPathLengths] = useState<ReadonlyMap<string, number>>(NO_PATH_LENGTHS)
  const { markdownBlocks, unresolvedPaths } = useMemo(() => {
    const unresolved = new Set<string>()
    if (!richMarkdown) return { markdownBlocks: [] as MarkdownBlock[], unresolvedPaths: unresolved }
    const resolvePath = (candidate: string) => {
      const length = pathLengths.get(candidate)
      if (length === undefined) unresolved.add(candidate)
      return length ?? 0
    }
    return { markdownBlocks: parseMarkdown(content, { resolvePath }), unresolvedPaths: unresolved }
  }, [content, richMarkdown, pathLengths])
  useEffect(() => {
    const resolvePaths = window.ensyncDesktop?.resolvePaths
    if (unresolvedPaths.size === 0 || typeof resolvePaths !== 'function') return
    const candidates = [...unresolvedPaths]
    let cancelled = false
    const record = (lengths: number[]) => {
      if (cancelled) return
      setPathLengths((current) => {
        const next = new Map(current)
        candidates.forEach((candidate, position) => next.set(candidate, lengths[position] ?? 0))
        return next
      })
    }
    resolvePaths({ candidates }).then((result) => record(result?.lengths ?? []), () => record([]))
    return () => { cancelled = true }
  }, [unresolvedPaths])
  const [collapsed, setCollapsed] = useState(false)
  const contentId = useId()
  const canCollapse = collapsible && isLongMessageContent(content)
  const isCollapsed = canCollapse && collapsed
  const preview = useMemo(() => {
    if (!canCollapse) return ''
    const plainText = blocks
      .map((block) => {
        if (block.type === 'code') return block.code
        if (block.type === 'paragraph' || block.type === 'heading') return directiveText(block.text)
        return ''
      })
      .join('')
      .trim()
    const characters = Array.from(plainText)
    return characters.length > 540
      ? `${characters.slice(0, 540).join('').trimEnd()}…`
      : plainText
  }, [blocks, canCollapse])

  return (
    <div className="message-content-shell">
      {isCollapsed ? (
        <div id={contentId} className="message-content message-content--preview">
          <p dir="auto">{renderDirectional(preview, createBidiCursor())}</p>
        </div>
      ) : (
        <div id={contentId} className="message-content">
          {richMarkdown
            ? renderMarkdownBlocks(markdownBlocks, projectPath)
            : <StructuredBlocks blocks={blocks} onOpenFile={onOpenFile} />}
        </div>
      )}
      {canCollapse && (
        <button
          className="message-collapse-toggle"
          type="button"
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          onClick={() => setCollapsed((current) => !current)}
        >
          {isCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          {isCollapsed ? 'Expand message' : 'Collapse message'}
        </button>
      )}
    </div>
  )
}
