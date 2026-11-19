---
description: Preview a factual session outcome and explicitly gate task completion
---

Capture a concise, factual outcome from only the relevant current-session
context and today's draft; do not dump broad session history. Do not invent work
or infer task completion from a ticket, PR, or discussion.

1. Inspect only the relevant current session context and today's Toronto-date
   draft. Distinguish verified changes from plans and unsupported claims.
2. A task checkbox represents a stable outcome. Record incremental progress as
   an indented, non-checkbox child bullet owned by today's journal, optionally
   with a date only when
   explicitly supplied; leave the outcome open until it is achieved. Do not
   turn a progress note into a new checkbox unless the user explicitly approves
   that distinct follow-up. A checked action stays completed even if its note
    mentions a next review.
    Daily activity is not carried into the next day's body or metadata. Use
    `/journal/update` to select a task and propose a context replacement or
    an explicit pending next action. Neither is
    a daily accomplishment or an implicit status change. Update and capture share
    the same targeted mutation and preview/apply safeguards.
    Preserve explicit `repo` metadata and repo mentions in task text; do not
    infer repo from prose or PR URLs. Use `/journal/update` for an explicitly
    requested repository-only edit, without requiring an activity note.
3. If recording an outcome without changing a task, run
   `yarn --cwd <active-checkout> journal:capture 'SUMMARY'` (with
   `--section "HEADING"` only if needed).
   This appends a normal outcome bullet and does not complete a task.
4. To add a progress note to a known task, use its exact stable ID:
   `yarn --cwd <active-checkout> journal:capture --task-id ID 'SUMMARY'`.
   This adds a non-checkbox child
   progress note; it does not extend or rewrite the task's outcome text and
   leaves its state unchanged, including when the task is already completed.
   To intentionally complete it, use `yarn --cwd <active-checkout>
   journal:capture --task-id ID --complete 'SUMMARY'` only after the user
   explicitly confirms that completion.
   A ticket or `PR #` is not a task ID. Never select the first ticket match; if
   an ID is unknown or duplicated, stop and ask the user to resolve the target.
5. Run the chosen command without `--confirm` first. Show its zero-context diff,
   target/date, and source SHA-256 (`absent` for a new draft). If the draft is
   new, the diff contains the full generated scaffold; review that whole scaffold.
   Explain whether it appends an outcome bullet, adds a progress note, or
    completes the explicitly targeted task. Quote SUMMARY as one shell argument;
    escape embedded apostrophes with shell quoting; treat it as data, not shell
    syntax. Ask for explicit approval of those exact
   changes and show the exact `--at ISO` and `--approve-hash HASH` preview tokens.
    The approval hash binds the target, date, source, options, timestamp, result,
    and pipeline; it is not proof of consent.
6. Only after approval, repeat the identical command, options, and summary with
   `--confirm --at ISO --approve-hash HASH` using those preview tokens. If the
   token is stale, date rolls over, source changes, or approval is not given,
   stop without writing; obtain a fresh preview and approval rather than
   recomputing silently. Report the date, target/outcome, and whether it was
   written; do not overstate status.
