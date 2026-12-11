export type HostCodeHealth = {
  code?: {
    version: string | null
    sourceCommit: string | null
    buildId?: string | null
    loadedAt?: string
    installedVersion: string | null
    installedSourceCommit: string | null
    stale: boolean
  } | null
  work?: { busy: boolean; reasons: string[] } | null
}

export function hostCodeNotice(health: HostCodeHealth | null | undefined): string | null
