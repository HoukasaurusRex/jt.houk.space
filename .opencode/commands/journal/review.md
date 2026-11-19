---
description: Review journal task outcomes and recommend next work without mutations
---

Review a journal and recommend useful next work. This is report-only: do not
change journal files, task trackers, PRs, or roadmap documents. Do not infer
completion or choose a priority for the user.

1. Select the requested date if provided; otherwise run the approved read-only
   `yarn --cwd <active-checkout> journal:brief --view decision` once. Use
   `--date YYYY-MM-DD` when a date was requested. Report its source/date/label
   and SHA-256; a published fallback is not evidence about today's work. The
   decision view reports compact task facts and truncation/omission counts;
   inspect only a scoped source passage when a reported gap or conflict requires
   it, not the full draft by default.
2. Use task outcomes, this day's child activity notes, current `context`,
    explicit `next_action`/`follow_up_of` lineage, blockers/follow-ups, and
   source IDs as journal facts only. Keep the decision view's status provenance
   and notes with those facts; do not mistake a composite open status for proof
    that every subaction is unfinished.
    Keep daily activity separate from background context and previous-day
    notes. A completed task's explicit next action is a separate pending
    proposal for the next start, not a reason to reopen the completed outcome.
    Use explicit `repo` metadata to disambiguate similarly named tasks across
    repositories. Repo names can also remain in text; do not infer missing repo
    metadata from prose or a PR URL, or infer ownership/status from a repo name.
   For a draft, report checkbox-derived status; an actual checkbox overrides
   stale task metadata. For a published prose journal, when
   `source.statusSource` is `task-metadata`, report the explicit ledger status
   as metadata-backed, including its `metadataField` (`tasks` or `open_tasks`)
   provenance and `checkbox: null`. Do not present that ledger status as a
   checkbox fact. Progress-note wording does not change status: a checked action
   remains completed even when a note mentions a next review, and notes do not
   complete open outcomes. Present a distinct follow-up as a suggestion, not a
   task, unless the user explicitly approves adding it. Select a priority only
   when the user explicitly supplies `--priority-task ID`; otherwise present
   selectable options without ranking them as commitments.
3. Run `yarn journal:prepare --view decision [--date YYYY-MM-DD]` once only when
   a draft and current external evidence are relevant. Its local GitHub/Jira CLI
   reads are bounded and read-only; label their source, observation status, and
   provenance. The script cannot access MCP; supplement only a genuine evidence
   gap through an actually available, relevant read-only MCP route, at most once
   per source. Do not duplicate CLI evidence with MCP, perform broad discovery,
   invoke subagents, or read Slack. Separate current tracker/PR observations
   from historical task state; present status does not establish past status.
4. If task meaning or a proposed reconciliation is unclear, ask one consolidated
   question about the affected task decisions. Never mark a task complete or
   mutate Jira. A requested Jira mutation requires a separate exact plan,
   supported MCP route, explicit confirmation, and immediate re-read; the local
   journal scripts do not perform it.
5. Return a compact report with: summary and source date; relevant completed,
   open, blocker, or follow-up facts; selectable next steps (not inferred
   priority); and unavailable/conflicting evidence. Omit empty sections and do
   not produce a full task inventory unless requested.
