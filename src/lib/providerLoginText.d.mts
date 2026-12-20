import type { Provider } from '../types'

export function providerLoginSummary(providers: Provider[]): string
export function providerLoginLabel(provider: Provider): string
export function loginCheckFailure(provider: Provider): string | null
