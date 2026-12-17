import type { ConversationMatch } from './conversationSearch.mjs'

// Wait until the tab is mounted and its usual scroll-to-latest has run.
// Scroll just this pane, including when several conversations are side by side.
export function revealConversationMatch(chatId: string, match: ConversationMatch) {
  requestAnimationFrame(() => {
    const viewport = document.querySelector<HTMLElement>(`[data-transcript="${CSS.escape(chatId)}"]`)
    const row = viewport?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(match.messageId)}"]`)
    if (!row || !viewport) return
    row.querySelector<HTMLButtonElement>('.message-collapse-toggle[aria-expanded="false"]')?.click()
    requestAnimationFrame(() => {
      if (!row.isConnected) return
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      let bounds = row.getBoundingClientRect()
      const needle = match.hit.toLowerCase()
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? ''
        const index = text.toLowerCase().indexOf(needle)
        if (index < 0 || index + needle.length > text.length) continue
        const range = new Range()
        range.setStart(node, index)
        range.setEnd(node, index + needle.length)
        const rect = range.getBoundingClientRect()
        if (!rect.height) continue
        bounds = rect
        break
      }
      viewport.scrollTop += bounds.top - viewport.getBoundingClientRect().top - viewport.clientHeight * 0.4
      row.animate([{ backgroundColor: 'rgba(88, 183, 119, 0.22)' }, { backgroundColor: 'transparent' }], 1750)
    })
  })
}
