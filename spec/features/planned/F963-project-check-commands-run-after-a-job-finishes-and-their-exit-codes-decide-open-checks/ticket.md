---
opened: 2026-12-05
---

# F963 · Project check commands run after a job finishes and their exit codes decide open checks

## Outcome

A project names its check commands in one committed file. After a worker job finishes, Limen runs each command in the job worktree and records the exit code. A command that fails becomes an `open-checks` line, so the coordinator sees the failure without reading the agent's bash history. Today Limen proves a check only from the agent's recorded bash calls. A pipe, a `;`, or OMP's persistent shell makes that proof void (`README.md`, "After the finish").

## Scope

- One file in the project, for example `.agents/limen/checks`, with one command on each line. Limen ignores lines with only whitespace and lines whose first character after whitespace is `#`, and removes a `\r` at the end of a line. When no command remains, nothing changes.
- Limen reads the file as committed at `HEAD` of the project root. A worker that edits the file in its worktree does not change the checks of its own job.
- Limen runs the commands only for a worker job that ends in the state `done`, before it records `done`, in the job worktree, one after the other.
- Before the first command, Limen records the commit of the worktree. When the worktree then holds uncommitted or untracked files, Limen adds one `open-checks` line that names them, because the result does not apply to the commit. Files that the commands change are not part of this line.
- Each command has a time limit, the same as the limit of `--prepare` (5 minutes by default).
- Limen writes each command, its exit code and its duration to the job record, and keeps the output in a log file in the job folder.
- A nonzero exit or a timeout adds one line to `open-checks`, with the command and the log file. The job is then `done with open checks`.
- Start in the code that writes `open-checks` and in the code that runs `--prepare`.

## Out of scope

- Reviewer jobs. They run their own checks.
- Devin jobs, which run no Limen hooks.
- Changing the "Note check" format or the bash-call rules for the agent's own evidence.
- A command that runs the checks on demand, outside a job finish. A continued job that ends `done` runs them at its own finish, as every worker job that ends `done` does.

## Acceptance

- A job in a project with no checks file finishes with the same record as before.
- A job whose checks all exit 0 has no `open-checks` line from them, and the record lists each command with exit code 0.
- A job with a check that exits 1 is `done with open checks`, and the line names the command and its log file.
- A check that runs past its time limit is stopped, and its line says `timed out`.
- A worker that removes a command from the checks file in its worktree still has that command run at its finish.
- In a project whose checks file holds at least one command, a job that ends with uncommitted files has an `open-checks` line that names them, and the record names the commit that the checks ran on.
- `limen jobs <id>` shows the check results.

## Notes

Source: a comparison with zeroshot (github.com/the-open-engine/zeroshot), where a script step "gives the same answer every time and uses no tokens". Open question: whether a failed check also sends the agent one more turn to repair, before the job ends. This ticket only records the result.
