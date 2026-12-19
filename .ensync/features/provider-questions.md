---
name: Provider questions
description: Interactive questions in Claude Code and Factory Droid, and scoped approval of local Codex commands and file changes.
---

# Provider questions

A provider run can stop mid-turn and ask the person something — a questionnaire,
or, on Factory Droid, permission to make a tool call. Ensync surfaces it in the
conversation, holds the run open while they decide, and sends their exact words
(or their chosen outcome) back to the CLI. These cards send the person's reply
or an explicit "not answered" / "not allowed".

The question card is supported for local runs on **Claude Code** and **Factory Droid**. Codex uses the separate local approval setting below.
SSH runs are refused explicitly (`question_unavailable`) because the remote
bridge buffers provider output one way with no channel back.

## Local Codex auto-approval

The native composer offers **Auto-approve** for a local Codex chat. It starts off.
Enabling it requires a separate confirmation naming the conversation and warning
about commands, private data and file changes. The selection lives in the window's
memory, keyed by project ID, project path, chat ID and workspace key. Closing the
tab clears it for future runs. Change the setting between runs. Use Stop to
interrupt a running turn. An already admitted turn retains its decision while its
native shell lease is live.

Only the authenticated desktop job route can supply a grant for a matching local
conversation. The Host checks the lease again at each decision. The journal,
workspace snapshots, queue and synced chat carry no grant. A phone, SSH target,
background runner or recovered job cannot opt in. Only the initiating desktop
shell may steer the granted turn. Another window cannot hand off a prompt
to this chat while auto-approval is enabled. A clean Git tree cannot establish
whether an external command ran. After a Host crash or invalid output, do not
replay an opted-in turn. A verified pre-activity fallback drops the grant.

The v2 app-server must confirm the active thread and turn. Each eligible
`item/commandExecution/requestApproval` or `item/fileChange/requestApproval`
gets one `accept` decision. A notice records the action type without copying the
command. No rule is installed. Network approvals, grantRoot, human checkpoints,
stdin, questionnaires, MCP requests, and separate permission requests remain
outside this grant. The operating system, provider and organizational policies
still apply. See `host/codex-approval.test.mjs` and `host/codex-live-turn.test.mjs`.

## Shared shape

`host/provider-questions.mjs` owns the provider-neutral model and the registry
the runners block on:

```
question         { type, provider, questionId, questions[], at }
questions[]      { index, kind, header, question, multiSelect, options[] }
options[]        { label, description | null, value | null }
question_resolved{ type, provider, questionId, cancelled, answers[], at }
```

`kind` is `question` or `permission`. A permission decision is the same shape
with the typing removed: `value` carries the provider's own outcome, an answer
must name one of the offered values, and the card shows no text box because a
typed sentence could never be sent as an approval.

An answer names the question **by index** and never re-sends question text, so a
renderer cannot reword what the provider asked. `ProviderQuestionRegistry`
refuses a partial, empty, or unknown-index answer and keeps the question open;
`closeAll()` resolves anything still pending as cancelled when a run ends, so no
runner can hang on a dead process. Question text is redacted on the way out
(`redactedRunEvent` in `host/chat.mjs`) because it is provider-authored; the
person's own answer is not, exactly like a prompt.

Questions are only offered for a run bound to a retained chat job — that job ID
is what routes the answer back. A run without one (`/api/chat/run` or the
background automatic-landing conflict resolver) keeps the decline-safely
behaviour untouched.

## Factory Droid

`droid.ask_user` is a server-to-client JSON-RPC request over
`droid exec --input-format stream-jsonrpc`. Schema pinned from the published
`@factory/droid-sdk` 0.7.0 type surface:

```
params  { toolCallId, questions: [{ index, topic, question, options: string[], multiSelect? }] }
result  { cancelled?, answers: [{ index, question, answer }] }
```

`DroidExecSession` answers with that exact result, echoing the question text the
CLI sent.

### Permission requests

`droid.request_permission` is the second server-to-client request, and it is
what a `git push` at the pinned `medium` autonomy level runs into. Captured live
from droid 0.191.1:

```
params  { toolUses: [{ toolUse: { type, id, name, input },
                       confirmationType,
                       details: <discriminated union on type> }],
          options: [{ value: ToolConfirmationOutcome, label, selectedColor? }],
          associatedSessionIds? }
result  { selectedOption: ToolConfirmationOutcome, comment?, editedSpecContent? }
```

The whole request is **one decision**, because Droid's result is a single
`selectedOption` covering every tool use it listed. `normalizeDroidPermission`
turns it into one permission question describing what is actually being
permitted — the exec `fullCommand` (not Droid's shortened `command`), the file
path, the MCP server and tool — and deliberately leaves out patch bodies and
file contents: a decision card is not a diff viewer.

**Ensync offers `proceed_once` and nothing else.** That is an allow-list in
`DROID_OFFERED_OUTCOMES`, and widening it is a one-line change made on purpose:

- `proceed_always*` (live label: "Yes, and always allow high impact commands
  (all commands)") persists an allow rule in the shared Factory config, so one
  click here would pre-approve later runs — including the unattended ones that
  have no question channel at all.
- `proceed_auto_run*` and `proceed_new_session*` raise autonomy for the rest of
  the session, quietly falsifying the level `#assertContainmentPinned` verified
  before the prompt was sent.
- `proceed_edit` is rejected by Droid's own result schema without
  `editedSpecContent`, which Ensync has no surface to collect.

Declining is not listed as an option either: it is the card's own "Don't allow",
which resolves to `cancel` — the same outcome Ensync sent for every permission
request before this surface existed. A request with no offerable outcome, no
readable tool use, or no retained job falls back to exactly that decline, so the
failure mode of anything unexpected is "not approved".

Verified end to end against droid 0.191.1 through `DroidExecRunner`: the CLI
asked to run `git push origin main`, the approval went back as
`{selectedOption: "proceed_once"}`, the push landed in the remote, and the turn
finished with a real final response instead of the "finished without a
verifiable final agent response" that a declined push used to produce.

One observed payload quirk: `details.riskLevelReason` is model-authored prose
and has been seen arriving with its spaces collapsed into one long word. The
command itself was exact in every capture, which is why it leads the card and
why `impactLevel` (Droid's own enum) is shown next to it.

Claude Code's permission channel stays deny-all for everything except
`AskUserQuestion` (see below). Only Droid uses the permission decision card.

A decline is never silent for the person. Verified against the droid CLI: a
cancelled tool batch breaks the agent loop immediately, and the exec-mode
"insufficient permission" message that would explain it is appended only in
non-interactive CLI mode — `--input-format stream-jsonrpc` runs as
`interactive-cli`/`json-rpc`, so Droid emits no closing assistant message and
still reports `agent_turn_completed` with reason `completed`. A turn that ends
that way therefore fails as `provider_permission_declined` (409), naming the
tools from `params.toolUses[].toolUse.name`, instead of the unexplained
`empty_cli_response`; the renderer treats that code as
`reconciliation_required` because Ensync Host has already committed the work
finished before the request. The pinned `medium` autonomy level refuses
`git push`, which is why the workspace-isolation prompt tells every provider
that the Host pushes and lands for it.

## Claude Code

The `AskUserQuestion` tool only reaches a client in `--print` mode when the Host
passes `--permission-prompt-tool stdio` **and** `--input-format stream-json`
(the same pair the official Agent SDK uses for `canUseTool`). Verified live
against claude 2.1.226:

- The CLI writes `{"type":"control_request","request":{"subtype":"can_use_tool",
  "tool_name":"AskUserQuestion","input":{"questions":[…]},"requires_user_interaction":true}}`
  and reads `control_response` frames from a stdin that stays open.
- Attaching to this channel does **not** change what Claude may do. A run that
  executed Bash and Read produced no control request at all: the CLI consults
  the prompt tool only for a call that would otherwise have to ask a human.
  Ensync therefore denies every non-`AskUserQuestion` request, which reproduces
  exactly what headless Claude already did on its own.
- The CLI does not exit while stream-json stdin is open, and exits 0 once it is
  closed. The channel closes stdin on a turn's `result` frame, so run parsing,
  timeouts, truncation, and cancellation are unchanged, except while a
  background subagent is still working (below).
- `--resume` still works with these flags (measured: two chained turns, both
  exit 0 on the same session ID).

**Line splitting is load-bearing.** `outputForwarder` in `host/chat.mjs` must
release a *complete* line as soon as it has one and hold back only a line still
missing its newline. It previously kept the last complete line of every chunk
until the next chunk arrived, which is invisible for display output (`flush()`
catches it after exit) but strands the terminal `result` frame — the frame that
ends the stream, so no next chunk ever comes. The run then sat with stdin open
until the inactivity watchdog killed it (measured: exit 143, `timedOut: true`,
after a turn that had otherwise completed correctly). Two tests in
`host/provider-questions.test.mjs` fail if that splitting regresses.

**Background subagents keep stdin open.** Measured against claude 2.1.267 on
2026-09-10. Plain `claude -p`, whose stdin is closed from the start, keeps
running while a background subagent (`task_type: "local_agent"`) is live and
gives the parent a follow-up turn once it reports, emitting one `result` per
turn. It does not wait for a background shell (`local_bash`): the shell is
`stopped` about five seconds after the last result and the CLI exits 0.
Closing stream-json stdin at the first `result` lost that wait. On 2026-09-10 a
Claude chat showed Finished while its last subagent was still working; the
subagent was interrupted ten minutes later, and the parent never read its
report. The channel therefore tracks Claude's `background_tasks_changed` level,
whose `tasks` list replaces the previous one and empties before the matching
`task_notification`. A successful `result` that arrives while the level lists a
subagent leaves stdin open and becomes a progress note; the next `result` with
no live subagent closes it, so the run's response is the turn that read the
report. Claude opens that follow-up turn with `system/init` within milliseconds
of the level emptying, so a report that wakes no turn closes stdin after a
30-second settle wait rather than leaving the inactivity watchdog to fail the
run. A failed `result` still closes stdin at once. Each `result` carries only
its own turn's `usage`, so the run's token counts are the sum across results and
stay unknown if any turn omits one. `session_state_changed`, which the Agent SDK
types describe as the idle signal, was not emitted in this mode.

**Background shells wake the parent too.** Measured against claude 2.1.296 on
2026-10-10: while stream-json stdin is open, a `local_bash` task that exits
emits `task_notification` and Claude opens a follow-up turn that reads its
output, exactly as interactive Claude Code re-invokes the agent. Closing stdin at
the first `result` made a turn such as "I'll write as soon as #261 lands" end
the run, and the CLI stopped the watcher. A successful `result` while the level
lists a shell is therefore held like a subagent's. Because a shell may be a dev
server that never exits, a wait that only shells keep open holds the inactivity
watchdog (the idle CLI is silent by design) and is bounded at 30 minutes; after
that stdin closes, Claude stops the shell, and the held result is the answer.
A live subagent waits without that bound, which applies once only shells remain.

**Known Claude limitation.** Headless Claude has no channel that returns a
*successful* AskUserQuestion result. Answering `{behavior:"allow"}` runs the tool
with no dialog attached and it reports "The user did not answer the questions",
and `updatedInput` is schema-checked against the tool's own input, so it cannot
carry answers. The one verified way to deliver the person's words is the denial
message, which reaches the model verbatim as the tool result — measured end to
end: Claude read the answer and continued the turn with it. The cost is that the
tool result is flagged `is_error` and the call appears in `permission_denials`.
That is a Claude headless limitation, not an Ensync choice, and it is never
shown to the person as a failure. Revisit if Claude ships a result-returning
client channel.

## Blocking and timeouts

A pending question or permission holds the inactivity watchdog in both runners
(`DroidExecSession#holdInactivity`, and `onSession().holdInactivity` from
`runProcess`): a person thinking is not a hung CLI. The hold is counted, not a
flag, so answering one of two open requests does not restart the watchdog while
the other is still waiting. The absolute hard timeout still applies, and
cancelling the run resolves everything pending as cancelled — which, for a
permission, is `cancel`.

## Surfaces

- `POST /api/chat/jobs/:jobId/answer` → `{ questionId, answers?, cancelled? }`,
  where a permission answer is `{ index, value }` naming an offered outcome.
  `ChatJobService.answer` refuses finished runs and non-local targets before it
  reaches a runner.
- `ChatJobSnapshot.pendingQuestions` reports what a live run is blocked on, for
  clients that do not replay the event buffer.
- The renderer derives pending questions from the replayed event buffer
  (`src/lib/providerQuestions.mjs`), so a window that reconnects mid-turn still
  sees the open question, and renders `ProviderQuestionCard` above the composer.
  Send stays disabled until every question has an answer; "Don't answer" sends an
  explicit cancellation. A permission renders in the same card with the text box
  removed and the actions relabelled "Send decision" / "Don't allow".
- The card carries its own scrolling. It sits between the transcript's scroller
  and the composer inside a chat panel whose every ancestor is `overflow:
  hidden`, so height the card takes is height the composer loses and no ancestor
  can scroll it back. `.provider-question` is therefore capped, shrinkable, and
  clips; `.provider-question__body` scrolls the questions while the header and
  the Send / Don't-answer row stay pinned. A question with several long options
  — or two questions at once — is otherwise unanswerable: its lower options, its
  text box and both buttons fall off the bottom edge with nothing to scroll.

- A question arriving alerts the device, because a run blocked on a person is
  the one state in Ensync that never resolves itself. Every window derives the
  open questions of **every** conversation from the same replayed event buffers
  the cards read, so a question asked in a pane nobody is looking at still
  rings. The alert marks an arrival, not a state: one ring per question id
  however often the panel re-renders it (about once a second while a run is in
  flight), and silence for a question that was already open when the window
  loaded. It reuses the device alert from Display preferences with its own
  words and its own unresolved two-note chime, and can be switched off without
  silencing the finished-task alert. `host/answer-needed-alert.test.mjs` is the
  contract.

`host/provider-questions.test.mjs` is the executable Host/renderer contract for
all of the above, including both wire formats driven against fake CLIs.
