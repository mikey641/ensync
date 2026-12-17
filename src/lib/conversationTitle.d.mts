import type { Chat } from '../types'

export function promptTitle(prompt: string): string
export function conversationTitle(chat: Pick<Chat, 'title' | 'messages' | 'continuation' | 'importSource'>, summary?: string | null): string
export const titleInstruction: string
export function requestFirstTitle(prompt: string): string
