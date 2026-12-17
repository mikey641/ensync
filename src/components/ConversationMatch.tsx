import type { ConversationMatch } from '../lib/conversationSearch.mjs'

export function MatchPreview({ match }: { match: ConversationMatch }) {
  return (
    <small className="conversation-match" dir="auto">
      {match.before}<mark>{match.hit}</mark>{match.after}
    </small>
  )
}
