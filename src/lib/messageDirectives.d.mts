export type FileCitation = { type: 'citation'; label: string; path: string }
export function messageDirectives(text: string): Array<{
  start: number
  end: number
  node: FileCitation | { type: 'text'; text: string }
}>
export function directiveText(text: string): string
