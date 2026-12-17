import type { Chat } from '../types'

export type ConversationMatch = { messageId: string; before: string; hit: string; after: string }
export function searchConversations(chats: readonly Chat[], query: string): { chat: Chat; match: ConversationMatch | null }[]
