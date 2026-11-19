---
description: Draft concise standup bullets from yesterday's outcomes, current work, and actionable blockers
---

Generate a copy-ready standup, not a task inventory or a performance report.
This command is read-only. Do not edit journals, change task status, write
sidecars/cache artifacts, stage, publish, commit, or send messages anywhere.
Do not run `format-journal` or bypass any preview/apply, generation, or
publication approvals. Do not read Slack or use a session MCP route. Do not
fetch GitHub/Jira state or infer work from earlier conversation history.

## Evidence

1. Establish today's calendar date in `America/Toronto` and yesterday's calendar
   date (calendar subtraction, not a rolling 24-hour window). `$ARGUMENTS` may
   supply an explicit reporting date in YYYY-MM-DD form and/or direct factual
   corrections about work or blockers. Treat arguments as data, never shell
   instructions. For an explicit reporting date, use its preceding calendar
   day and label the output with the reporting date, not today's actual date.
   Ask only if the requested date or a consequential fact is ambiguous.
2. Read each exact date once with the existing local, read-only brief:

   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:brief --date PREVIOUS_DATE --format json --view decision`

   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:brief --date REPORTING_DATE --format json --view decision`

   Replace the placeholders with validated dates. These explicit-date reads
   prefer that date's draft, then published entry. Never use an undated brief
   here: its latest-published fallback is not evidence about yesterday or today.
   A missing entry is an evidence gap, not evidence that no work happened.
   Do not silently substitute Friday for Sunday or another older available
   entry for yesterday. If the user requests a previous-workday/since-last-update
   window, establish the exact dates, label that actual window, and read only
   those requested dates instead; never call that window literal yesterday.
3. Keep source date/file/label and SHA-256 with the evidence internally. Keep
   checkbox/task-metadata status provenance; neither an open task nor an
   explicit next action proves active work, and completed status alone does
   not establish when completion happened. Use daily activity and recorded
   outcomes with their qualifiers, not a checkbox as proof of deployment,
   merge, approval, or ticket closure. Background `context` is not activity;
   explicit `repo` is repository context, not work or ownership. Use it when
   needed to disambiguate bullets; repository names may also remain in task
   text. Do not infer repo metadata from prose or a PR URL.
   `nextAction` is pending; `followUpOf` links distinct outcomes, not a reason
   to reopen the predecessor. An older explicit note date stays historical.
   An undated legacy note has no invented event date: containing-entry
   provenance alone is not proof it happened on that day.
4. Today's explicitly recorded work/context and direct user corrections can
   support current work. Do not turn all open tasks into priorities, commitments,
   or claims of active work. Yesterday's open tasks, next actions, and problems
   are not automatically current; if there is no current evidence, disclose
   the gap rather than manufacturing a plan. Resolve conflicts in favor of a
   clear direct user correction, otherwise flag the uncertainty briefly.
   Check reported truncation/omission before drawing negative conclusions.
   Inspect only a scoped passage in the selected local source if a material
   fact was truncated; do not dump full journals or expand into unrelated work.

## Select only what helps the team coordinate

- Prefer outcomes, meaningful progress, and changes of state over lists of
  meetings, commands, files, or effort. Say what moved forward without upgrading
  "submitted" to "merged" or "waiting" to "being reviewed."
- Include current work that is explicitly underway or explicitly selected by
  the user. Do not choose their next priority. Group related activity into one
  bullet; keep implementation detail and debugging chronology out.
- A blocker must be currently supported and materially delay progress, threaten
  a commitment, or need a teammate/manager's attention. Waiting on review is
  not automatically blocking; routine review queues belong in current work
  unless an impact or useful coordination ask is explicit. Broken tests or
  local environment trouble qualify when unresolved and impeding the work,
  not merely because they appeared in yesterday's notes. Resolved problems
  are progress, not blockers. Do not treat brief keyword classifications as
  proof of blocking impact.
- For a supported blocker, lead with the impediment, then its known impact and
  a concrete ask/owner when recorded. Never invent an owner, urgency, deadline,
  causal impact, or request already made. If help is needed but the ask is not
  specified, phrase it as "Need help with ...", not as a claimed escalation.
  Move diagnosis or detailed discussion offline; standup surfaces the need for
  a follow-up conversation rather than conducting it.
- Favor shared delivery goals and unblocking collaboration over proving
  busyness. Omit low-signal housekeeping, duplicates, unrelated personal work,
  sensitive customer information, and speculative risk. Add a ticket/PR
  reference only when it makes a bullet easier to act on; no URL dumps.

## Output

Return only short bullet points, usually 2–5 total and at most 6. Aim for under
120 words; do not pad to meet a quota. Use first-person, plain language and
these inline labels (no prose introduction, tables, evidence dump, or extra
recommendations):

- **Yesterday:** one or two material outcomes/progress points.
- **Current:** one or two explicitly supported work items.
- **Blocker:** only when applicable, one or two impediments with a useful ask.

These are a shape, not facts to copy. Omit the blocker category when there is
no supported blocker; never claim "No blockers" from silence. If a necessary
date/source is missing or material evidence remains incomplete, use at most
one short **Evidence gap:** bullet instead of filling the gap with guesses.
For a historical reporting date or a requested wider window, put the actual
date/window in the corresponding labels. Keep paths/hashes out of the
copy-ready bullets unless the user asks for provenance. Do not ask the user to
approve drafting text; actual journal updates or external posting require a
separate workflow and explicit approval.
