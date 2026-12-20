/**
 * The Automatic routing algorithm moved to host/automatic-routing.mjs because
 * host/ is the only source directory the installed app ships beside the daemon
 * (desktop/package.json copies ../host into Resources and never copies src/).
 * The renderer and the Host connector API must resolve Auto with one
 * implementation or an external bot would route differently from the app, so
 * this module stays as a re-export: existing renderer imports are unchanged.
 */
export {
  DEFAULT_FALLBACK_PROVIDER_ORDER,
  conversationProviderId,
  normalizeFallbackProviderOrder,
  orderedAutomaticProviders,
  selectAutomaticFallbackProviderAfterRefresh,
  selectAutomaticProvider,
  selectAutomaticProviderAfterRefresh,
} from '../../host/automatic-routing.mjs'

export function automaticSendUnavailableReason(providers) {
  const runners = providers.filter((p) => p.chatExecution === 'supported' && p.routeKind === 'subscription')
  if (!runners.length || runners.some((p) => p.installed == null
    || (p.installed && ['unavailable', 'unknown'].includes(p.authenticationState)))) {
    return 'Ensync could not verify an available provider yet. Check provider status and try again.'
  }
  const connected = runners.filter((p) => p.connected)
  if (connected.length && connected.every((p) => p.usage === 100)) {
    return 'All connected providers reported 100% usage. Check their reset times in Provider status and usage.'
  }
  const installed = runners.filter((p) => p.installed)
  if (!installed.length) return 'Install a supported CLI from Agent connections to use Auto.'
  if (installed.every((p) => p.authenticationState === 'not_authenticated')) {
    return 'Sign in to a provider in Agent connections to use Auto.'
  }
  return 'No eligible subscription is available. Check the account details in Agent connections.'
}
