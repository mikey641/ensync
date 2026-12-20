// Provider discovery can be slower than the Host itself. A successful catalog
// is positive evidence, but its failure alone says nothing about reachability.
export function createHostReachability(readHealth, report) {
  let inFlight = null
  let catalogRevision = 0
  return {
    catalogReceived() {
      catalogRevision += 1
      report(true)
    },
    check() {
      if (inFlight) return inFlight
      const revision = catalogRevision
      inFlight = Promise.resolve().then(readHealth).then((health) => {
        if (health?.ok !== true || health.service !== 'ensync-host' || health.apiVersion !== 1) {
          throw new Error('Unrecognized Host response.')
        }
        report(true, health)
      }).catch(() => {
        if (revision === catalogRevision) report(false)
      }).finally(() => { inFlight = null })
      return inFlight
    },
  }
}

export function runtimeCliCounts(online, providers) {
  if (!online || !providers.length || providers.some((p) => p.installed == null)) {
    return { installed: null, authenticated: null }
  }
  const installed = providers.filter((p) => p.installed)
  const accounts = installed.filter((p) => p.routeKind === 'subscription')
  const verified = accounts.every((p) => ['authenticated', 'not_authenticated'].includes(p.authenticationState))
  return {
    installed: installed.length,
    authenticated: verified ? accounts.filter((p) => p.authenticationState === 'authenticated').length : null,
  }
}
