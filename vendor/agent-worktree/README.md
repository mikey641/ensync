# Patched agent-worktree for Windows

`win32-x64/wt.exe` is agent-worktree 0.13.6 with one fix: it uses
`dunce::canonicalize` instead of `Path::canonicalize`.

**Why it's here:** the published 0.13.6 `wt.exe` turns its storage folder into a
Windows verbatim path (`\\?\C:\...`) and passes that path to `git worktree add`.
Git for Windows can't create folders under that path, so every Ensync chat fails
to start on Windows:

    fatal: could not create leading directories of '//?/C:/.../workspaces/<repo>-xxxxxx/<branch>/.git': Invalid argument

**Where it comes from:**

- Upstream fix: https://github.com/nekocode/agent-worktree/pull/11
- Build branch: `ensync/windows-0.13.6` on https://github.com/mikey641/agent-worktree
  (upstream 0.13.6 plus the fix commit c23d087), built by its `windows-build`
  workflow, run https://github.com/mikey641/agent-worktree/actions/runs/47099420165
- That run checks the fix on a Windows machine. The published 0.13.6 fails
  `wt new` there, while this build passes `wt new`, `wt ls`, `wt status` and
  `wt merge`.
- `wt.exe.sha256` holds the digest the run printed. Packaging refuses to stage a
  binary that doesn't match it.

**When to remove it:** once upstream releases the fix, bump `agent-worktree` in
package.json and the pinned version, then delete this folder and the Windows
branches in `host/agent-worktree-client.mjs` and `scripts/stage-agent-worktree.mjs`.
