import type { Provider } from '../types'
import type { EnsyncHostHealth } from './ensyncHost'

export function createHostReachability(
  readHealth: () => Promise<EnsyncHostHealth>,
  report: (online: boolean, health?: EnsyncHostHealth) => void,
): { catalogReceived(): void; check(): Promise<void> }

export function runtimeCliCounts(online: boolean, providers: Provider[]): {
  installed: number | null
  authenticated: number | null
}
