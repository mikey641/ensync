---
name: Message rendering
description: Markdown conversation rendering and native file/link opening rules.
---

# Message rendering

Desktop and phone share the Markdown parser in `src/lib/markdown.mjs`. The browser
file viewer uses `src/lib/messageContent.mjs`. Both preserve fenced and inline code,
leave unmatched prose intact and render text through React or DOM nodes. Raw HTML
in messages is never injected.

Both parsers use `src/lib/messageDirectives.mjs` for Markdown directives. The
micromark and mdast directive extensions locate the original source ranges, including
double-colon updates pasted into a sentence. A Codex file citation shows the filename
and optional page number. Desktop uses the existing native reveal button, browser
mode uses the file viewer and phone shows an inert filename. Browser completion
and other titled updates show the title as plain text. Never interpret attributes
as commands, HTML or new Markdown. Search and previews use the visible labels.
Copy, the full latest-prompt dialog, stored text and provider input retain the source.
See `host/message-directives.test.mjs`. Keep the parser versions aligned in both
package locks because the mobile build also runs in isolation.

Supported structure: ATX headings, paragraphs, GFM pipe tables (with per-column
alignment and a horizontally scrollable wrapper), ordered/unordered lists with nesting,
blockquotes, thematic breaks, bold/italic/strikethrough, inline code, links, images, and
bare https autolinks. Setext headings are intentionally unsupported so a `---` divider in
agent output never converts the preceding paragraph into a heading.

Link and file-opening rules:

- `http(s)` and `mailto` links render as anchors with `target="_blank" rel="noreferrer"`;
  the desktop shell's existing window-open and will-navigate guards route them to the
  system browser. Other schemes (`javascript:` and friends) render as plain text.
- Local file references — link destinations that are absolute, `~/`, drive-letter, or
  `file://` paths, and inline code that looks like a file path (optionally with a
  trailing `:line[:column]`) — render as clickable chips only when the native bridge is
  present. The chip calls `ensyncDesktop.openPath` on channel
  `ensync:workspace:open-path`; the main process authorizes the sender, expands `~`,
  resolves relative paths against the chat's project path, retries with the `:line`
  suffix stripped, requires the target to exist, and opens it with the OS default app
  (`shell.openPath`). Failures return `{ ok: false }` and the chip shows a transient
  "Couldn't open" state. Browser mode has no bridge, so these render as plain inline code.
- Local paths written bare in prose (`~/…` anywhere, or a rooted `/a/b…` at the start of
  a word) also become chips, including paths with spaces or non-Latin names. Text alone
  cannot say where such a path ends, so `barePathCandidate` hands everything up to the end
  of the line to `ensyncDesktop.resolvePaths` (channel `ensync:workspace:resolve-paths`,
  `desktop/src/bare-path-resolution.mjs`), which returns the length of the longest prefix
  that exists on disk — cut at word ends, tolerating trailing sentence punctuation and a
  `:line[:column]` suffix. `MessageContent` parses once to collect candidates and again
  with the answers; anything that names nothing on disk stays plain text. Relative paths
  and cloud-drive paths are not resolved. Long messages resolve them too once expanded;
  their collapsed preview and browser mode keep bare paths as text.
- Images with `http(s)` sources render inline (lazy-loaded, size-capped); local-path
  images render as an openable file chip — the OS viewer is the display surface.

Every prose block keeps the bidirectional-text contract from display preferences:
`dir="auto"` plus `unicode-bidi: plaintext` on paragraphs, headings, list items, table
cells, and blockquotes, while code blocks and inline code stay LTR-isolated. All styling
uses the shared semantic tokens in `theme.css`. Every stored user and agent message
exposes the same copy action, which copies the original Markdown source unchanged rather
than rendered text or bidi markup. The action appears on pointer hover and keyboard
focus, stays visible for touch input, and does not apply to provider notes.

Provider notes (CLI-visible progress text, never hidden reasoning) stream above the
working line while a run is active. When the run completes, its notes (the last 40) are
copied onto the agent reply as `message.notes` and render as the same note cards above
the reply text, so they stay in the conversation after the run's event buffer is cleared
by the next run, and persist and sync with the message. Failed or stopped runs produce no
reply, so their notes remain only in the execution panel.

Within a block, phrases written in the opposite direction render inside `<bdi>`. A cursor
from `src/lib/bidiText.mjs` walks one block at a time — across bold, links, and plain text
alike, because a line can start inside a link — and marks the runs to isolate: the base
direction is the first strong letter of each rendered line, that letter is never isolated
so `dir="auto"` still resolves the same direction, and a run ends at the next
base-direction letter or at a quote or bracket that is not inside a word. Digits, prices,
and inner punctuation stay in the phrase they belong to, so an English sentence quoting
Hebrew keeps its closing quote, its `₪4,000`, and its "5 photos" where they were written
instead of having them pulled into the Hebrew run. Both conversation renderers use it, and
isolation is markup only: no directional control characters are ever added to stored or
copied text.

File link labels carry their own direction from their first strong letter
(`linkLabelDirection`); labels that spell out a rooted path, and all code and path chips,
stay LTR. `dir="auto"` skips elements with their own `dir`, so a block whose only words
are file links takes `dir="rtl"` from its first label (`linkOnlyLineDirection`) and
overrides `plaintext` through `data-link-only-line`. Surrounding prose always wins.
