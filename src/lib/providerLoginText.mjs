export function providerLoginSummary(providers) {
  const accounts = providers.filter((p) => p.routeKind === 'subscription')
  const authenticated = accounts.filter((p) => p.authenticationState === 'authenticated').length
  const unverified = accounts.filter((p) => p.installed !== false
    && p.authenticationState !== 'authenticated' && p.authenticationState !== 'not_authenticated').length
  if (unverified) {
    if (authenticated) return `${authenticated} authenticated · ${unverified} unverified`
    return accounts.every((p) => p.installed === null) ? 'Checking logins…' : 'Login checks incomplete'
  }
  return `${authenticated} authenticated ${authenticated === 1 ? 'CLI' : 'CLIs'}`
}

export function providerLoginLabel(provider) {
  if (provider.installed === null) return 'Checking…'
  if (!provider.installed) return 'Not installed'
  if (provider.routeKind === 'local') return 'Local runtime'
  if (provider.authenticationState === 'authenticated') return 'Authenticated'
  if (provider.authenticationState === 'not_authenticated') return 'Not authenticated'
  return 'Login unverified'
}

export function loginCheckFailure(provider) {
  return provider.installed && provider.authenticationState === 'unavailable' ? provider.status : null
}
