---
opened: 2026-12-05
---

# F962 · limen land refuses a branch whose tip has no PASS review

## Outcome

In a project that turns the gate on, `limen land` merges a branch only when a reviewer job gave `PASS <sha>` for the commit at the tip of that branch. A commit after the review makes the review out of date, so `land` refuses again. Today the reviewer writes `PASS <sha>` or `FAIL <sha>` as its first line, but "the harness does not gate it" (`templates/reviewer.md`). The coordinator can land a branch with a FAIL review or with no review.

## Scope

- Start in `src/commands/land.ts`, next to the strict ticket check that refuses a land today.
- Find the reviewer jobs of the branch: job records with `role` = `reviewer` and the same branch. Read the first line of each `result`.
- The gate reads only the newest reviewer job of the branch: the one that ended last in the state `done`. A reviewer job that runs, failed or stopped does not count. The gate passes when that result is `PASS <sha>`, `<sha>` is a hex commit id (full or short), and it resolves to the tip commit of the branch. Limen resolves `<sha>` as an object id only, so a ref name does not pass, also a ref name that is spelled in hex.
- `land` merges the commit that the gate checked. A commit that arrives on the branch after the check is not merged.
- A project setting turns the gate on. The default is off, so `land` in other projects does not change.
- An override flag with a reason lets a person land without a PASS. The land commit message records the reason.
- The refusal message names the tip sha, the newest review and its sha, and the command that starts a review.

## Out of scope

- Changing the reviewer prompt or the `PASS <sha>` / `FAIL <sha>` format.
- Starting a review automatically.
- A merge done with git or on GitHub, without `limen land`.
- Gating `limen ticket check`.

## Acceptance

- With the gate on, `land` of a branch with no reviewer job exits nonzero and merges nothing.
- With the gate on, `land` of a branch whose newest review is `FAIL <tip sha>` exits nonzero.
- With the gate on, `land` of a branch with `PASS <older sha>` and a newer commit exits nonzero, and the message names both shas.
- With the gate on, `land` of a branch with `PASS <tip sha>` merges.
- With the gate on, the override flag with a reason merges, and the land commit message holds the reason.
- With the gate off, `land` behaves as before, and the land suite passes unchanged.

## Notes

Source: a comparison with zeroshot (github.com/the-open-engine/zeroshot), where "each reviewer returns a verdict from a fixed set and the graph routes on it". Open question: the name and the place of the project setting. `limen planning` keeps a similar plant setting.
