---
type: journal-entry
title: "Stage 3b Planning gate — both blocks-now items resolved, PROMOTEd"
timestamp: 2026-07-17T00:00:00+00:00
run: improved-reading-quality
stage: s3b_planning
relates_to: [[JOURNAL-improved-reading-quality-s3-followups]]
status: resolved
---

# Resolution of the two "blocks-now" open questions from the Stage 3b gate

The planning-aggregator's verdict was GO, conditional on two items. Both are
resolved here rather than bounced back to the human as separate questions,
since both are answerable from evidence already in hand.

## Resolved: OPT-A architecture ratification

The planning-aggregator flagged that every task/estimate/milestone in the
Stage 3b plan assumes OPT-A (the flat single-file normalizer pipeline) but
found no formal ratification record in its own 5 input artifacts.

That ratification already happened: the human PROMOTEd the Stage 3
Architecture gate (`GATE-improved-reading-quality-s3-run-d31a57b2-1.md`),
which explicitly selected OPT-A as the chosen architecture (see
`artifacts/improved-reading-quality/s3_architecture/gate_verdict.json`,
ADR "Use a flat pure-function pipeline for text normalization (OPT-A)").
The planning-aggregator simply didn't have that Stage 3 gate record as an
input. No further action needed — OPT-A is ratified.

## Resolved: stale milestones content fed to planning-aggregator

The aggregator caught a mismatch between an inline `milestones` blob in its
own prompt (task IDs on an "IRQ" scheme) and the real on-disk
`milestones.json` (task IDs on the "RDQ" scheme, matching all other
artifacts). Root cause: the `--input milestone_plan=@.../milestones.json`
CLI flag used to work around this framework's `sequencing`→`planning-
aggregator` output/input naming mismatch reads the file content once at
process start — before that same invocation's `sequencing` skill re-ran and
rewrote `milestones.json` with fresh content from an earlier partial attempt.

Not a plan defect: the aggregator independently verified the real on-disk
file cross-checks perfectly against `task_decomposition.json`,
`dependency_graph.json`, and `estimates_by_task.json` (identical task IDs,
critical path, and hour totals), and evaluated its GO verdict against that
verified file, not the stale inline copy. No plan content is in question.

This is a one-off artifact of the manual `--input` workaround used to route
around three separate naming mismatches in `sdlc_ai`'s own skill manifests
in this stage (`tech_stack` vs `tech_stack_declaration`, `milestones` vs
`milestone_plan`, and the self-referential `concern_checklist` template
variable) — see the sdlc_ai orchestrator's `--input KEY=@path` semantics in
`sdlc_ai/orchestrator/skill_runner.py`. Worth a framework fix (either the
orchestrator re-reading `@path` values per-skill instead of once at start,
or fixing the underlying output/input name mismatches so `--input` aliasing
isn't needed at all) — filed as a TODO, not a blocker on this run.
