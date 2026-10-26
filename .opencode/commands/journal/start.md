---
description: Review morning evidence and explicitly approve exact journal changes
---

Start today's journal in a concise, evidence-based tone. Never infer task status,
intent, or priorities. Do not read Slack, infer work from session context, or pass
raw Slack content to a model. Do not use a session MCP route.

1. Establish today's date in `America/Toronto`. Run the canonical, already-allowed
   read-only command exactly once (the checkout path is intentionally pinned):

   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:prepare --morning`

   Do not call `journal:brief`; it would duplicate the packet used for the same
   AI synthesis. The standalone `journal:brief` remains an offline command for
   other workflows. Report unavailable routes honestly.

2. Summarize the packet first, in this order: carry-over candidates; incoming
   review requests; waiting items or discrepancies; evidence coverage and any
   truncation/omission; then decisions or questions. Include counts and the
   packet's coverage statuses. Packet candidate summaries can be truncated.
   Inspect an exact candidate with
   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:prepare --morning --detail CANDIDATE_ID`.
   Local detail is isolated and does not call GitHub. PR detail IDs have the
   exact form `pr~OWNER~REPO~NUMBER` and fetch that PR directly without search.
   Use full, exact detail/title text when proposing tasks; if adding a PR task,
   include its complete canonical GitHub URL because journal start does no
   network metadata enrichment.

3. Selectable carries include local checkbox candidates and open tasks from
   canonical `tasks` frontmatter, including metadata-backed tasks without a
   checkbox in the current draft. A task checkbox records the outcome's state;
   indented, non-checkbox child bullets are progress updates, optionally dated.
   Keep the outcome open until it is achieved. A checked action remains
   completed even if a progress note mentions a next review; do not turn that
   note into a new checkbox unless the user explicitly approves the distinct
   follow-up. For metadata-backed tasks, the current draft's checkbox state
   takes precedence over stale metadata, and progress-note wording never makes
   a completed task selectable. If both `tasks` and legacy `open_tasks`
   frontmatter exist, treat `tasks` as authoritative. For compatibility, read
   legacy `open_tasks` entries as open, but write canonical `tasks` only going
   forward; do not automatically migrate historical entries. Canonical task
   records have stable IDs, section/category, outcome text, links, and explicit
   `open` or `completed` status, with optional `updates: [{text, date?}]` notes.
   For a selected open record, carry its stable task ID, section/category,
   outcome text, links, and progress updates with dates when present; do not
   infer dates. Use the exact `source.taskId` as the `--carry` argument, never
   the packet candidate `id`. Metadata-only reconciliation entries that are
   malformed or otherwise not selectable remain informational and cannot be
   carried.
   Preserve existing headings and carry-forward categories. Ask one selection
   question covering chosen carry items, incoming work, waiting or
   discrepancies, extra tasks, and any user-designated priorities; priorities
   must be stated by the user, not inferred. Ask a focused follow-up only when
   section/category assignment is materially ambiguous.

4. When ticket evidence is missing for ticket keys the user supplied, fetch
   only those explicit keys once with `journal:prepare --morning
   --tickets-only --ticket KEY ...`. This mode requires `--morning` and skips
   local/GitHub reads and unrelated recollection. Do not repeat discovery or
   fetch keys that already have sufficient evidence. Do not use it to infer
   which tickets the user means.

5. For each approved section/category, run strict read-only
   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:preview --section "HEADING" --carry SOURCE_TASK_ID "TASK DESCRIPTION"`
   with the selected exact `--carry` source task IDs and each new task
   description as a quoted argument. Repeat `--carry SOURCE_TASK_ID` for each
   selected task. Do not use shell substitution, script blocks, or unquoted
   descriptions. Show the complete diff and the exact `--at` and
   `--approve-hash` values printed by that preview. There are no writes before
   confirmation; this start workflow does not use `journal:stage`, create
   stage/cache files, load environment credentials, or make network calls.

6. Ask for separate explicit confirmation of the complete preview. Only after
   confirmation run `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:start`
   with identical section, carry IDs, and quoted descriptions plus
   `--confirm --at ISO --approve-hash HASH`, using the exact values from that
   preview. The hash binds local source, options, and pipeline; it is not proof
   of human consent or external-evidence freshness.
   If applying sections sequentially, a prior apply can invalidate later
   previews: generate the next preview after the previous apply, or re-preview
   and obtain confirmation again. Never silently recompute or apply stale
   preview values. If the user does not approve the complete preview, leave
   files unchanged.

7. Report the resulting path, date, and changes. Do not alter the separate
   `/journal/finish` stage/publish workflow.
