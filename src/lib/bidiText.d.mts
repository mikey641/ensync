export type BidiDirection = 'ltr' | 'rtl'

export type BidiRun = { text: string; isolate: boolean }

export type BidiCursor = { split(value: unknown): BidiRun[] }

export function characterDirection(value: unknown): BidiDirection | null
export function firstStrongDirection(value: unknown): BidiDirection | null
export function linkLabelDirection(value: unknown): BidiDirection
export function linkOnlyLineDirection(prose: string, labels: string[]): 'rtl' | null
export function createBidiCursor(): BidiCursor
