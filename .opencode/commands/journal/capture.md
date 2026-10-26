---
description: Preview a factual session outcome and explicitly gate task completion
---

Capture a concise, factual outcome from the current session. Do not invent work
or infer task completion from a ticket, PR, or discussion.

1. Inspect only the relevant current session context and today's Toronto-date
   draft. Distinguish verified changes from plans and unsupported claims.
2. A task checkbox represents a stable outcome. Record incremental progress as
   an indented, non-checkbox child bullet, optionally with a date only when
   explicitly supplied; leave the outcome open until it is achieved. Do not
   turn a progress note into a new checkbox unless the user explicitly approves
   that distinct follow-up. A checked action stays completed even if its note
   mentions a next review.
3. If recording an outcome without changing a task, run
   `yarn journal:capture SUMMARY` (with `--section "HEADING"` only if needed).
   This appends a normal outcome bullet and does not complete a task.
4. To add a progress note to a known task, use its exact stable ID:
   `yarn journal:capture --task-id ID SUMMARY`. This adds a non-checkbox child
   progress note; it does not extend or rewrite the task's outcome text and
   leaves its state unchanged, including when the task is already completed.
   To intentionally complete it, use `yarn journal:capture --task-id ID
   --complete SUMMARY` only after the user explicitly confirms that completion.
   A ticket or `PR #` is not a task ID. Never select the first ticket match; if
   an ID is unknown or duplicated, stop and ask the user to resolve the target.
5. Run the chosen command without `--confirm` first. Show the complete preview
   and explain whether it appends an outcome bullet, adds a progress note, or
   completes the explicitly targeted task. Ask for explicit approval of those
   exact changes.
6. Only after approval, repeat the same command with `--confirm`. If approval is
   not given, do not write. Report the date, target/outcome, and whether it was
   written; do not overstate status.
