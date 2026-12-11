const WORK_LABELS = {
  chat_job: 'a chat is running',
  landing: 'an automatic landing is active',
  delivery: 'a delivery is active',
  scheduled_task: 'a scheduled task is running',
  phone_broker: 'a phone job is running',
}

function shortVersion(code, commitField, versionField) {
  const commit = code?.[commitField]
  if (typeof commit === 'string' && commit) return commit.slice(0, 7)
  const version = code?.[versionField]
  return typeof version === 'string' && version ? version.slice(0, 7) : null
}

/**
 * The window notice for a Host that runs older code than is installed. Null
 * when the Host is current or does not report its code (older Hosts).
 */
export function hostCodeNotice(health) {
  const code = health?.code
  if (!code || code.stale !== true) return null
  const running = shortVersion(code, 'sourceCommit', 'version')
  const installed = shortVersion(code, 'installedSourceCommit', 'installedVersion')
  const reasons = Array.isArray(health?.work?.reasons) ? health.work.reasons : []
  const waitingFor = reasons.map((reason) => WORK_LABELS[reason] ?? reason).join(', ')
  const versions = running && installed ? ` (${running}; installed ${installed})` : ''
  return waitingFor
    ? `The Ensync Host is still on older code${versions}. It restarts on the new code as soon as it is idle — waiting because ${waitingFor}.`
    : `The Ensync Host is still on older code${versions}. It restarts on the new code within a minute, once it stays idle.`
}
