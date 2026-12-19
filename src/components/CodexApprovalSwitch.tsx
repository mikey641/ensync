import { useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Check, ShieldAlert } from 'lucide-react'
import './CodexApprovalSwitch.css'

export function CodexApprovalSwitch({ enabled, busy, title, onChange }: {
  enabled: boolean
  busy: boolean
  title: string
  onChange: (enabled: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const headingId = useId()
  const detailId = useId()
  const label = 'Auto-approve Codex commands and file changes in this chat'
  return (
    <>
      <button
        type="button"
        className="context-chip codex-approval"
        role="switch"
        aria-checked={enabled}
        aria-label={label}
        disabled={busy}
        title={busy ? 'Finish or stop the current run before changing Codex auto-approval.' : label}
        onClick={() => enabled ? onChange(false) : dialog.current?.showModal()}
      >
        <ShieldAlert size={13} />
        <span className="context-chip__label">Auto-approve</span>
        {enabled && <Check size={12} />}
      </button>
      {createPortal(
        <dialog ref={dialog} className="codex-approval-dialog" aria-labelledby={headingId} aria-describedby={detailId}>
          <form method="dialog">
            <h2 id={headingId}>Auto-approve Codex in this chat?</h2>
            <p className="codex-approval-dialog__chat" dir="auto">{title || 'New conversation'}</p>
            <p id={detailId}>Codex can run commands and change files without asking again. Commands could read private mail, send data or delete files. Enable this only for work you trust.</p>
            <p>Applies to local Codex runs launched from this chat in this window. Turn it off between runs, or use Stop to end a running turn.</p>
            <div>
              <button type="submit" autoFocus>Cancel</button>
              <button type="button" disabled={busy} onClick={() => {
                dialog.current?.close()
                onChange(true)
              }}>Enable for this chat</button>
            </div>
          </form>
        </dialog>,
        document.body,
      )}
    </>
  )
}
