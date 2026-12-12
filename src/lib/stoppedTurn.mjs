/** The message the Continue action sends into a stopped Claude session. */
export const CONTINUE_STOPPED_TURN_MESSAGE = 'Continue where you stopped.'

const SESSION_ID = /^[A-Za-z0-9-]{8,128}$/

/**
 * The resumable Claude session of a turn that ended without a final answer,
 * read from the Host's terminal job error. Null for every other failure.
 */
export function stoppedTurnResume(error) {
  const payload = error && typeof error === 'object' ? (error.payload ?? error) : null
  if (!payload || payload.code !== 'empty_cli_response') return null
  const resume = payload.resume
  if (!resume || typeof resume !== 'object' || resume.provider !== 'claude') return null
  if (typeof resume.sessionId !== 'string' || !SESSION_ID.test(resume.sessionId)) return null
  return {
    provider: 'claude',
    sessionId: resume.sessionId,
    readOnly: resume.readOnly === true,
    tools: Array.isArray(resume.tools) ? resume.tools.filter((name) => typeof name === 'string') : [],
    notes: Array.isArray(resume.notes) ? resume.notes.filter((note) => typeof note === 'string') : [],
  }
}

/**
 * The chat session entry that makes the next turn resume the stopped Claude
 * session: same provider and target, synced up to and including the failed
 * user message, which the resumed session already holds.
 */
export function sessionForStoppedTurn(resume, { targetKey, messageCount }) {
  if (!resume || typeof targetKey !== 'string' || !Number.isInteger(messageCount) || messageCount < 1) return null
  return { provider: resume.provider, sessionId: resume.sessionId, targetKey, syncedMessageCount: messageCount }
}
