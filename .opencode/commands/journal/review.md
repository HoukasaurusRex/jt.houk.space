---
description: Review journal task outcomes and recommend next work without mutations
---

Review a journal and recommend useful next work. This is report-only: do not
change journal files, task trackers, PRs, or roadmap documents. Do not infer
completion or choose a priority for the user.

1. Select the requested date if provided; otherwise run the approved read-only
   `yarn --cwd <active-checkout> journal:brief` once. Use
   `--date YYYY-MM-DD` when a date was requested. The output identifies the
   selected source/date and whether it used today's draft or a published-entry
   fallback. State that source clearly; a current published fallback is not
   evidence about today's work.
2. Use the deterministic brief's task outcomes, indented non-checkbox progress
   notes, explicit blockers, follow-ups, and source IDs as journal facts only.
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
3. Run `yarn journal:prepare [--date YYYY-MM-DD]` once only when a draft and
   current external evidence are relevant. Its local GitHub/Jira CLI reads are
   bounded and read-only. The script cannot access MCP; supplement only through
   an actually available, relevant read-only MCP route, at most once per source
   as needed. Do not perform broad discovery, invoke subagents, or read Slack.
   Separate current tracker/PR/session observations from the historical
    journal task state. Do not claim a present status establishes what was
   true on the journal date.
4. If task meaning or a proposed reconciliation is unclear, ask one consolidated
   question about the affected task decisions. Never mark a task complete or
   mutate Jira. A requested Jira mutation requires a separate exact plan,
   supported MCP route, explicit confirmation, and immediate re-read; the local
   journal scripts do not perform it.
5. Return a compact report with: summary and source date; relevant completed,
   open, blocker, or follow-up facts; selectable next steps (not inferred
   priority); and unavailable/conflicting evidence. Omit empty sections and do
   not produce a full task inventory unless requested.
