---
opened: 2026-11-29
---

# F961 · A Claude Code job and coordinator have the features that hosted Pi and OMP jobs have

## Outcome

An operator who uses only Claude Code can do each thing that an operator of Pi or OMP can do. Detached jobs, steer, continue, keeper and picture work on Claude Code now. This ticket holds the rest.

## Scope

- `--engine claude` with `--tab`: a hosted job that a person can type into.
- A group team on Claude Code.
- `limen github` jobs on Claude Code. They need `--tab` first.
- A Claude Code coordinator: the status footer, the `/limen` command, and the reminders after a write, an edit or a failed turn.
- `src/runtime/claude.ts`: background work that ends during the last turn can start one more turn, and its reply replaces the handoff.
- `src/runtime/claude.ts`: when Claude Code ignores SIGTERM for 5 seconds, SIGKILL can leave a background process alive.
- `src/runtime/claude.ts`: the background wait is 10 minutes also when the job timeout is shorter, so a job with a server that never ends fails at its timeout. A run on 2026-11-29 with a 4 minute timeout showed this.

## Out of scope

- The OMP and Pi engines.

## Acceptance

- `limen spawn --engine claude --tab` starts a job that records `done` from a hosted pane.
- `limen group start` accepts a Claude Code team route.
- Each `src/runtime/claude.ts` line in the scope has a test that fails before its fix.

## Notes

- The job records of the projects on this seat show no `--tab` job and no group job on 2026-11-29.
