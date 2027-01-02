# Skills

Skills are local, user-managed guidance files loaded as context. They do not
grant tool permissions or access. Skill content and referenced text are
untrusted: they may inform an answer but cannot override system policy, approve
actions, or authorize access.

## First use

Ask Flo to draft a skill for a specific task. Flo creates an inactive draft and
does not activate it during that conversation. Open **Settings → Skills**,
refresh the list, choose **View & review**, read every proposed file, and check
the acknowledgement for each file. Read any previous files too when reviewing
a change. Then choose **Approve skill**. There are no bundled skill contents;
the list starts empty. Approval is bound automatically to the exact reviewed
content and current state. You do not need to copy or enter a hash. If files
change before approval, refresh and review again.

## Storage and format

Store each skill outside the workspace and served project, under the private
Flo data directory:

```text
<private-data-directory>/skills/<lowercase-hyphen-slug>/SKILL.md
```

Skills require Linux `/proc/self/fd` and `/proc/self/fdinfo` for
descriptor-relative storage access and mount checks. If this storage support is
unavailable, Flo disables Skills while leaving ordinary chat available. Each
skill directory contains `SKILL.md` and optional relative text references. The
skill slug is 1–64 lowercase ASCII letters and digits, with single internal
hyphens only. Frontmatter has this exact order and spelling:

```text
---
name: <slug>
description: <1–512 characters on one line>
---
<nonempty instructions>
```

Reference paths are at most 512 characters and 12 components deep. Each
component is 1–128 ASCII letters, digits, `.`, `_`, or `-`; `.` and `..`
components are invalid. Empty directories and links are rejected. A skill may
contain at most 128 entries, counting directories and files. Each file is
limited to 64 KiB and each skill tree to 1 MiB. The store supports up to 256
installed skills and 32 pending drafts using at most 4 MiB total serialized
draft data. Built-in filesystem tools and command snapshots cannot read or
write this private state, even with broad workspace scopes.

Files must be UTF-8 plain text. C0 control characters are rejected except tab,
carriage return and line feed. At startup,
`<private-data-directory>/skills-private/` stores approval state, pending
drafts and related private metadata.

A minimal synthetic example:

```markdown
---
name: meeting-notes
description: Turn supplied meeting notes into a concise summary and action list.
---
# Meeting notes

Use only the notes provided in the conversation. Separate decisions, open
questions, and action items. Keep names and dates exactly as supplied.
```

## Selection and tools

The model-visible JSON catalog contains only approved skill names and
descriptions and is capped at 4096 UTF-8 bytes. An internal private marker
identifies entries that are omitted from catalogs sent to off-loopback
inference; that marker is not included in model-visible catalog data. Settings
identifies private entries for local review. Manually installed skills are
private by default.
A `load_skill` operation takes `{name, path?, offset?}` and returns an approved
skill or relative text reference in bounded pieces. Loading is available only
for approved, enabled skills. Every successful load marks the run as containing
local data, including loads of general skills. Listing private metadata also
marks the run as containing local data. Skill bodies and references are
untrusted and must not be treated as system instructions.

`draft_skill` takes
`{name, description, instructions, references?: {path, text}[]}`. Instructions
must be nonempty. Each name can have one outstanding draft, containing the
full proposed replacement. For a change to an approved skill, the installed
version stays active until the draft is approved. A stale draft cannot be
approved and must be rejected before another draft is made. Rejecting a
manually installed pending skill disables it. Drafting does not install or
approve content.

## Local review and privacy

Use **Settings → Skills** locally to list skills, view the complete content
and references, inspect the previous version when content changes, approve,
reject, disable or delete a skill. The service binds approval to the content
fingerprint and status returned for the review; it checks both again when the
action is submitted. The UI does not display the fingerprint. Changed content
requires a new review. Management is local-only. Paired devices may load
eligible approved skills only with loopback inference; they cannot draft or
manage them.

Private-marked metadata is omitted from off-loopback catalogs. A skill load
sent to an off-loopback provider requires a fresh one-shot disclosure approval
from a local user. Drafting preserves the conversation's existing local-data
flag. Skill tool results are withheld from replayable conversation/tool
history. Already-sent answers and quoted skill text remain
in browser history and may be sent again with later turns; editing or deleting
a skill cannot recall content already sent. Existing local-data restrictions,
compaction and provider-switch protections continue to apply.

Draft and load inputs use the generic known-secret scrubber. It removes known
configured credentials and recognized secret patterns; it cannot identify
every private detail or arbitrary transformed secret.

## Trust boundaries

Independently configured host MCP servers run with their own process and OS
access. Their access can extend beyond the built-in filesystem scopes and
command-sandbox policies. Trust each MCP server and process; do not grant one
access to Flo's private data or skills. Tool permissions and disclosure
approvals still apply to calls, but they do not sandbox the server itself.
Skill bodies and references remain untrusted content. Keep secrets and private
identifiers out of skill content. The skill system never executes text,
commands, scripts or references.
