---
description: Stage, review, and explicitly approve publication of a journal entry
---

Finish a journal through independent evidence, task-decision, generation,
candidate-review, and publication approvals. Never infer task status or priority.
Do not use `yarn format-journal` or another path to bypass these gates.
First read `.opencode/journal/task-updates.md`, the shared task selection,
evidence, activity/context/status, repo, and optional Jira-action workflow also
used by `/journal/update`. Follow it rather than duplicating task-update rules.

1. Select the intended date (today in Toronto unless the user requested one).
   From the active checkout, run `yarn --cwd <active-checkout> journal:prepare
   --view decision [--date YYYY-MM-DD]` first; include `--date` only when
   requested. Read its selected date, fallback reason, draft file, and source
   SHA-256. Stop if preparation fails, selects no draft, or its source file is
   not a `.draft.md`. Disclose an earlier draft fallback. This is local CLI
   evidence; reuse it for the shared workflow's scoped suggestions. Do not read
   Slack, inspect broad session context, use a session MCP route, or use subagents.
2. Then run `yarn --cwd <active-checkout> journal:brief --date PREPARED_DATE
   --format json --view decision`. Verify requested-draft label, date, and source
   SHA-256 match preparation. On mismatch or source change, stop and re-evidence
   the exact local source; never silently resynthesize. Use compact task facts
   once; inspect scoped source lines/diff only for truncation, conflict, or
   missing evidence. External observations are separate from historical checkbox
   status. Unknown is not evidence of no activity or completion. A composite
    `open` source status does not prove every subaction is unfinished.
   Before ordinary task updates, run the shared workflow's **Finish deferral
   gate**. Offer open tasks under `On Hold` as suggestions only; a heading never
   changes status. Explicit selection and separate approval of the complete
   `journal:backlog` draft/backlog move preview are required. No separate backlog
   slash command is needed. A decline leaves the draft and evidence unchanged.
   After an approved move, re-run
   `yarn --cwd <active-checkout> journal:prepare --view decision --date PREPARED_DATE`
   and `yarn --cwd <active-checkout> journal:brief --date PREPARED_DATE --format json --view decision`.
   Verify the same exact draft/date and matching new source SHA-256, replace the
   pre-move hash, and only then proceed to task decisions and generation. Never
   reuse a pre-deferral hash, sidecar approval, or candidate approval after a move.
3. Use the shared workflow's multi-select for any tasks, including completed
   tasks, or the explicit "Review all open tasks" choice. Resolve the selected
   tasks one at a time before generation; no task selection changes status.
   Collect accepted per-task answers into one proposed sidecar. Task status
   comes only from the source checkbox after applying an approved sidecar,
   never prose or external status. Unselected tasks remain unchanged.
   Per-task
   `updates` replaces the entire progress-note list: preserve existing notes and
   their explicit dates in order, then append only approved new notes. Never
   infer note dates or silently clear history; inspect scoped source notes when
   compact evidence omits them. Omit unchanged task directives and do not create
   a sidecar when every task is unchanged. Individual answers do not authorize
   file creation or generation.
   Before creating it, show its complete JSON and obtain approval of those exact
   contents. Then create only that file under ignored `.cache/journal/` using
   the patch tool. Follow the exact schema and safeguards in the README's
   **Journal finish reference**, including context/next-action fields; do not
   edit the draft to record task-update decisions. The separately approved
   deferral gate is the only pre-generation draft-move exception; it requires
   fresh evidence afterward. Do not create an empty
   sidecar. Optional Jira comments/transitions follow only the shared workflow's
   separate exact-tool-call approval and immediate re-read gates. They do not
   authorize a local write or generation, and local journal scripts never
   mutate Jira. Do not call `journal:add` inside finish: preserve the verified
   source and pass accepted decisions through the approved sidecar instead.
4. Ask separately for approval to make one AI generation attempt. Only then run
   `yarn --cwd <active-checkout> journal:stage --date PREPARED_DATE
   --expect-source-hash SOURCE_SHA256 --view decision` and add
   `--task-updates .cache/journal/FILE.json` only for the approved sidecar. It
   reads `.env` for credentials (never print/expose them), makes at most one
   model call with retries disabled, and writes only ignored cache artifacts.
   Do not pass full prior entries or raw Slack content. Never auto-retry failed
   exact inputs; stop and ask about remediation or changed-input authorization.
5. Present the decision output's candidate ID/hash, source hash, destination,
   sidecar hash (if any), cache/model-call counts, summary, full prose, and
   relevant task facts once. Check against evidence; confirm prose distinguishes
   done from pending and progress is not turned into a task. Describe activity
   from this day, context as background, and explicit next actions as pending;
   do not turn carried context into a new accomplishment. Body stays prose-only.
   Verify explicit `repo`, repository mentions, and all other task metadata
   against the shared workflow and approved sidecar. Updates accept a short
   name or owner/name, or `repo: null` to clear it; omission preserves it.
   Do not repeat full output or reread it unnecessarily. A summary-only revision
   is model-free: show just its exact diff and new identity/hash, reuse unchanged
   prose/evidence, and request fresh publication approval. Otherwise ask
   separately for publication approval of the reviewed candidate/hash. A hash
   binds bytes, not consent; heuristic checks do not prove semantic correctness.
6. Only after approval of that exact candidate, publish using its exact values:
   `yarn --cwd <active-checkout> journal:publish --candidate CANDIDATE_ID
   --approve-hash SHA256`. Publication makes no model/network call and verifies
   candidate, source, sidecar, configuration, and absent destination. On any
   guard failure, stop; do not retry with different flags or a legacy formatter.
   The unchanged source draft may be removed by successful publication.
7. Verify/report using scoped journal-path status and diff. Ordinary `git diff`
   omits untracked files; inspect one or use `git diff --no-index -- /dev/null
   content/journal/DATE.md` (exit 1 means a difference). Do not stage, commit,
   clean cache artifacts, or infer metrics. Cache artifacts remain ignored; any
   requested cleanup requires exact-path inspection and separate approval.
