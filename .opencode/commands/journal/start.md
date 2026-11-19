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
   other workflows. The morning packet also discovers all Jira tickets assigned
   to the authenticated Jira user with
   `assignee = currentUser() AND statusCategory != Done ORDER BY key ASC`,
   using the CLI's `--paginate` support. This excludes every Done-category
   status, not just a status literally named Closed. Report unavailable routes
   honestly; never substitute a guessed account or a broad project search.

2. Summarize the packet first, in this order: carry-over candidates; incoming
   review requests and assigned Jira tickets; waiting items or discrepancies;
   evidence coverage and any
   truncation/omission; then decisions or questions. Include counts and the
   packet's coverage statuses. Packet candidate summaries can be truncated.
   Inspect an exact candidate with
   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:prepare --morning --detail CANDIDATE_ID`.
   Local detail is isolated and does not call GitHub. PR detail IDs have the
   exact form `pr~OWNER~REPO~NUMBER` and fetch that PR directly without search.
   Use full, exact detail/title text when proposing tasks. For new PR review
   tasks, use the packet's author-backed proposal: print the mapped nickname
   in the outcome text, and keep the complete canonical GitHub URL in `pr_url`
   metadata, not in the outcome. Persist the actual GitHub author login as
   `pr_author`, not a reviewer's login or a display name. Match authors against
   `config/journal-teammates.local.json` by non-null GitHub login,
   case-insensitively: a match belongs in `Team Reviews`; a known author absent
   from a successfully loaded map belongs in `External Reviews` and uses
   `@login` in the text. Missing author/map evidence or conflicting matches
   remains unclassified; do not guess a name or section. Fetch only the exact
   PR detail if the packet lacks the author evidence needed for a proposal.
   Derive `jira_url` as `https://lightspeedhq.atlassian.net/browse/KEY` from an
   explicit ticket key. Do not invent a ticket when evidence is ambiguous.
   Assigned Jira tickets are incoming candidates, not automatically today's
   work. Report assigned-discovery coverage separately from explicit-key ticket
   hydration and from the candidate display limit. Include all discovered
   eligible keys from the packet's assigned-ticket index in selection, including
   those omitted from the bounded candidate preview. Explicit backlog matches
   remain deferred unless the user opens the backlog and selects them; report
   their separate suppression count without treating it as a discovery failure.
   The packet's `backlog` fields are `available`, `count`, and
   `deferredAssignedCount`. Every `assignedTicketIndex` entry retains its key
   and has a `deferred` boolean; exclude entries marked `deferred: true` from
   normal selection, not from discovery totals. Never infer which entries are
   deferred from the aggregate count alone.
   Do not describe display omissions
   as discovery failures or claim complete discovery after a failed/partial read.
   Jira detail IDs have the exact form `jira~KEY`. Use the same `--detail`
   command to fetch only that exact ticket's full summary/status without
   repeating assignment discovery or GitHub reads. Obtain exact title text for
   a truncated or index-only selected ticket before proposing its task.
   Show the current Jira status as external evidence, never as the journal's
   checkbox state. Propose selected new tasks using `KEY: exact summary`, with
   `ticket` and canonical `jira_url` metadata, and the existing `Projects`
   category unless the user chooses another appropriate heading. Do not infer
   priority, repo, intent, or completion from assignment or Jira status.
   Compare ticket identity with existing local tasks and carries to expose
   possible duplicates; do not automatically add another task, merge distinct
   outcomes, or hide assigned tickets merely because a linked task exists.
   Explicit backlog placement is different from an ordinary linked task: it
   excludes that deferred work from normal daily selection, not from Jira
   discovery coverage. Do not suppress a distinct PR review just because its
   ticket key also occurs in the backlog.

   If the packet reports a backlog, offer "Open backlog" alongside the normal
   morning choices. Recommend reviewing it only as an option, never as inferred
   priority or evidence that work is ready. Do not list backlog outcomes, run
   `journal:backlog`, or fetch their ticket evidence before the user agrees to
   open it. Declining leaves it out of the workflow. Opening is read-only and
   does not activate anything: run
   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:backlog`, then let the user
   explicitly select exact backlog task IDs. Keep this local; do not repeat
   morning discovery or call `journal:brief`.

3. Selectable carries include local checkbox candidates and open tasks from
   canonical `tasks` frontmatter, including metadata-backed tasks without a
   checkbox in the current draft. A task checkbox records the outcome's state;
   indented, non-checkbox child bullets are that journal day's activity updates,
   optionally dated. They are evidence about the source day, not a history to
   copy into today's activity. `context` is a concise current-state snapshot,
   not an accomplishment. An explicit `next_action` is pending follow-up work.
   Keep the outcome open until it is achieved. A checked action remains
   completed even if a progress note mentions a next review; do not turn that
   note into a new checkbox unless the user explicitly approves the distinct
   follow-up. For metadata-backed tasks, the current draft's checkbox state
   takes precedence over stale metadata, and progress-note wording never makes
   a completed task selectable as a carry. A completed task with a structured,
   explicitly recorded `next_action` can offer a separate follow-up candidate;
   selecting it creates a new task ID linked by `follow_up_of`, never reopens
   the completed task. Notes such as "submitted for review" can support a
   proposed next action, but do not authorize a new task: ask for its exact
   wording and approval before recording it with `/journal/update` or an approved
   finish sidecar. Read the resulting canonical task records from the selected
   journal, not unpublished finish candidates or cache sidecars. Never infer
   completion from external status, progress notes, or context. If both
   `tasks` and legacy `open_tasks`
   frontmatter exist, treat `tasks` as authoritative. For compatibility, read
   legacy `open_tasks` entries as open, but write canonical `tasks` only going
   forward; do not automatically migrate historical entries. Canonical task
   records have stable IDs, section/category, outcome text, links, and explicit
   `open`, `on-hold`, or `completed` status, with optional
   `updates: [{text, date?}]` notes. On-hold tasks are not selectable carries;
   an unchecked checkbox never implicitly activates one. Do not infer this
   status from headings or previous waiting notes.
   For a selected open record, carry its stable task ID, section/category,
   outcome text, links, author identity, explicit `repo`, and current context.
   Preserve repo on separate linked follow-ups as well. Repository mentions
   may remain in task text; never infer repo metadata from prose or PR URLs,
   or remove those mentions from the outcome. Do not copy any
   previous-day progress updates into today's body or task metadata; today
   starts with an empty activity list. Do not infer note dates or silently
   summarize historical notes into context. Propose relevant remaining-action
   wording/context for explicit selection instead. Use the exact
   `source.taskId` as the `--carry` argument, never
   the packet candidate `id`. Metadata-only reconciliation entries that are
   malformed or otherwise not selectable remain informational and cannot be
   carried.
   Preserve existing headings and carry-forward categories. Ask one selection
   question covering chosen carry items, incoming reviews and assigned Jira
   tickets, waiting or
   discrepancies, extra tasks, and any user-designated priorities; priorities
   must be stated by the user, not inferred. Ask a focused follow-up only when
   section/category assignment is materially ambiguous.

4. When ticket evidence is missing for ticket keys the user supplied, fetch
   only those explicit keys once with `journal:prepare --morning
   --tickets-only --ticket KEY ...`. This mode requires `--morning` and skips
   local/GitHub reads and unrelated recollection. Do not repeat discovery or
   fetch keys that already have sufficient evidence, including assigned-discovery
   or exact Jira-detail evidence. This mode does not repeat assigned-ticket
   discovery. Do not use it to infer
   which tickets the user means.

5. For each approved section/category, run strict read-only
   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:preview --section "HEADING" --carry SOURCE_TASK_ID "TASK DESCRIPTION"`
   with the selected exact `--carry` source task IDs and each new task
   description as a quoted argument. Repeat `--carry SOURCE_TASK_ID` for each
   selected task. Carries stay in their source section by default; only when
   the user explicitly requests a move, add `--move-carries` to both preview
   and apply. To select a completed source task's explicit next action, use
   `--follow-up SOURCE_TASK_ID` in the resolved next-action section. To approve
   revised remaining-action wording or context for a selected open carry, use
   `--carry-updates '[{"id":"SOURCE_TASK_ID","text":"APPROVED OUTCOME","context":"APPROVED CONTEXT"}]'`;
   only selected carry IDs may be changed, omitted fields are preserved, and
   `context: null` explicitly clears context. These options never change the
   source journal or edit a matching task already in today's draft; use
   `/journal/update` to change that current task. Repeat every option
   identically on apply.
   For an explicitly selected backlog item, use repeatable `--backlog TASK_ID`
   instead of `--carry`. Preserve its original category; do not silently reroute
   it to a new heading. The preview
   must show both the daily draft addition and the backlog removal/history
   change. Activation preserves the stable ID and metadata, sets status to
   `open`, and starts with an empty daily activity list. Historical notes stay
   historical. Do not create a duplicate new task by copying its description.
   For new tasks with metadata, add `--task-metadata 'JSON_ARRAY'`
   with one object per positional description, in the same order (use `{}`
   for a description without metadata). Allowed fields are `ticket`,
   `jira_url`, `pr_url`, `pr_author`, `repo`, `context`, `next_action`, and
   `follow_up_of`. Show those exact metadata values as
   part of the preview; they are bound by the approval hash. Keep URLs out of
   new outcome text; revise carried wording/context only when explicitly
   selected, and never rewrite historical task wording. Do not use shell substitution,
   script blocks, or unquoted
   descriptions. Show the complete diff and the exact `--at` and
   `--approve-hash` values printed by that preview. There are no writes before
   confirmation. The preview/apply steps do not use `journal:stage`, create
   stage/cache files, load environment credentials, or make network calls;
   the preceding preparation step performs the read-only discovery.

6. Ask for separate explicit confirmation of the complete preview. Only after
   confirmation run `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:start`
   with identical section, carry/follow-up/backlog IDs, carry-updates JSON, quoted
   descriptions, and task-metadata JSON plus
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
