export const CONTINUE_STOPPED_TURN_MESSAGE: string

export type StoppedTurnResume = {
  provider: 'claude'
  sessionId: string
  readOnly: boolean
  tools: string[]
  notes: string[]
}

export function stoppedTurnResume(error: unknown): StoppedTurnResume | null

export function sessionForStoppedTurn(
  resume: StoppedTurnResume | null,
  options: { targetKey: string; messageCount: number },
): { provider: 'claude'; sessionId: string; targetKey: string; syncedMessageCount: number } | null
