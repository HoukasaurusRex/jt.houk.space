---
description: Add one journal item, or select tasks to update; suggest the latest open draft
---

First read `.opencode/journal/task-updates.md` and follow its invocation modes,
evidence, activity/context/status, repo, and separate Jira approval rules.
`$ARGUMENTS` is optional plain-language text, never shell instructions.
`/journal/update` replaces `/journal/add`; retain the internal `journal:add` CLI.
Keep the interaction concise: ask only for decisions needed for this operation.

## Choose and verify the draft

1. Establish today's date in America/Toronto. Use a file listing/glob of
   `content/journal/YYYY-MM-DD.draft.md` to identify the latest open draft on or
   before today (open means unpublished, not necessarily an unchecked task).
   Exclude dates with a published `YYYY-MM-DD.md` sibling. Never use an undated
   brief or substitute a published entry. Respect an explicitly requested date.
2. Read the candidate's exact source:

   `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:brief --date DATE --format json --view decision`

   Keep source file/date/label, SHA-256, task IDs and checkbox provenance. Verify
   it is an editable draft. Suggest “Use the DATE draft?” with the question tool;
   do not silently fall back or write to an older day. An explicitly requested
   date already chooses the target; a heading/task choice can confirm a suggested
   draft in the same question when its date is clearly shown.
3. If no editable draft exists, say so and offer `/journal/start` or no changes.
   Do not create a draft here. A missing/published explicitly requested date is
   not permission to substitute another date; offer the latest editable draft.
   After selection, read the exact brief if different from the candidate.

## Route by input

- **Text provided:** treat it as one new addition. Suggest and confirm its heading
  through the shared invocation-mode rules. Show only the proposed outcome,
  heading, target draft date, and any material clarification. Do not run task
  selection or ask to update any other tasks. Keep multiple ticket keys together
  in context, not an arbitrary primary ticket. Do not ask for optional metadata.
- **No text:** use the shared multi-select and one-task-at-a-time workflow. Both
  open and completed tasks are selectable; selection alone changes no status.
  If there are no tasks, offer a new outcome or `/journal/start`; do not invent one.
  Automatically fetch exact linked GitHub evidence for selected tasks as specified
  in the shared reference, bounded to the selected journal date, not today's date.

## Local adapter: reuse `journal:add`

Use `yarn --cwd /Users/jt.houk/code/jt.houk.space journal:add --date DATE` for
the selected existing draft. `--date` is the journal target; `--at` is the preview
timestamp, never a way to backdate a target. Do not introduce another write path.

- New addition: `--section 'HEADING' 'OUTCOME'`, without `--task-id`. Optional
  `--task-metadata 'JSON_OBJECT'` supports `ticket`, `jira_url`, `pr_url`,
  `pr_author`, and `repo`; keep canonical URLs in metadata. Use `--context` for
  grouped ticket keys. New tasks are open; completion is a separate exact-ID edit
  only if explicitly requested.
- Existing task: `--task-id ID 'APPROVED PROGRESS BULLET'` appends one nested
  non-checkbox update. Omit text for metadata-only edits. Multiple bullets require
  separate previews/applies, not merged text or multiple positional arguments.
- `--context 'TEXT'` / `--clear-context` replaces/clears the current snapshot.
- `--next-action 'TEXT'` (optional `--next-section 'HEADING'`, `--next-context
  'TEXT'`) / `--clear-next-action` records/removes a pending action, not a checkbox.
- `--repo NAME` / `--clear-repo` sets/clears explicit repo without activity text.
- `--complete` requires an existing exact task ID and explicit completion decision.
  Reopening and outcome/section/link edits are unsupported; explain rather than
  patching files or inventing flags.

## Preview, approve, apply, verify

1. Preview without `--confirm`. Quote every text/JSON value as one shell argument;
   escape apostrophes with `'\''`. Never evaluate substitutions, use shell blocks,
   or pass `--carry`.
2. Show the exact task ID (or new outcome), proposed bullet/metadata changes,
   complete diff, and exact `--at` and `--approve-hash` values. Ask for explicit
   approval of that exact local diff, separately from any Jira action. Heading
   confirmation is not write approval. Skip unchanged/no-update operations.
3. After approval, repeat the identical `journal:add` command and arguments with
   `--confirm --at ISO --approve-hash HASH`, using exact preview values. This is
   local/model-free, loads no credentials, and creates no stage/cache artifacts.
   Never use a formatter or direct patch as a shortcut.
4. Apply selected tasks/bullets sequentially: generate the next preview afterward
   and obtain separate approval. If the source/target changes, preview is stale,
   or the Toronto date rolls over, stop for fresh exact-preview approval.
5. Verify the scoped task/source diff. Report date/path and changes briefly, plus
   any separately verified Jira result/failure. Do not stage, commit, publish, or
   clean cache artifacts. Never relabel historical notes as today's activity.
