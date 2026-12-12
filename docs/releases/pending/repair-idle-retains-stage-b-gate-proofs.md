# Administrative task reopens keep verified Stage-B receipts

## What

An audited repair reopen (`repair_idle`, the #3389 retry-circuit escape) no
longer discards the Stage-B gate receipts that verified the task's unchanged
code. The reopen now clears only the proofs whose consumers are
generation-scoped — `pre_check` (the #2828 settlement-wedge scan treats its
absence as the normal post-reopen shape and refuses to repair an idle task
whose pre_check is still present), `critic_sounding_board` (the retry
escalation ladder reads it by bare presence), and `council` (its completion
barrier checks `workflowGeneration` anyway) — while `reviewer`,
`test_engineer`, and `critic` receipts survive the reopen.

## Why

`repair_idle` is bookkeeping on a task whose code state did not change, but
it cleared the full workflow gate set. After the documented
`tests_run` completion-gate catch-22 escape for multi-round collection tasks
(block → plan revision → audited force-reopen), that clearing forced a full
Stage-B re-verification of **unchanged code**: in the field incident
(2026-12-12), a task whose reviewer had APPROVED and whose test engineer had
passed 81/81 on an untouched commit had to re-earn both verdicts — plus a
fresh sounding board — solely because the administrative reopen had rotated
the generation.

With this change the escape costs what it should: the settlement-backed
Stage A recovery (which proves the committed accepted settlement for exactly
the code the receipts verified) plus one fresh binding. The retained
receipts complete the required set and the workflow advances to `tests_run`
without re-reviewing unchanged code.

The mutation invariant is untouched: `accepted_mutation` still clears the
full gate set, so genuinely new work after a reopen always starts gateless,
and the retained receipts cannot outlive an accepted mutation. Receipts carry
no code digest, so out-of-band edits are not detected.

## Caveats

- The `tests_run` completion-gate catch-22 itself is unchanged by design —
  multi-round collection tasks still belong as sliced plan tasks; this change
  only stops the conformant escape from punishing plan surgery with
  redundant re-verification.
- Council-gated plans still require a fresh `submit_council_verdicts` run
  after a reopen: the council receipt keeps its explicit
  exact-generation completion check.
