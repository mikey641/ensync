export const TRANSCRIPT_PROVIDER_NOTE_LIMIT = 6

/**
 * Provider notes are live transcript content only: once a run reaches any
 * terminal state the conversation ends on the final reply or terminal status,
 * while the CLI execution panel keeps the complete retained note history.
 */
export function transcriptProviderNotes(executionEvents, sending) {
  if (!sending || !Array.isArray(executionEvents)) return []
  return executionEvents
    .filter((event) => event && event.type === 'note')
    .slice(-TRANSCRIPT_PROVIDER_NOTE_LIMIT)
}

const NEW_TURN = /"type"\s*:\s*"(?:assistant|system"\s*,\s*"subtype"\s*:\s*"init)"/

/**
 * True when the provider has already answered and the run stays open only so a
 * background task can report back: the newest held note has no later turn.
 */
export function awaitingBackgroundTask(executionEvents) {
  if (!Array.isArray(executionEvents)) return false
  for (let index = executionEvents.length - 1; index >= 0; index -= 1) {
    const event = executionEvents[index]
    if (!event) continue
    if (event.type === 'note') return event.held === true
    if (event.type === 'question' || event.type === 'started') return false
    if (event.type === 'output' && typeof event.text === 'string' && NEW_TURN.test(event.text)) return false
  }
  return false
}
