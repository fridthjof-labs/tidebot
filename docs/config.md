# Configuration reference

Tidebot reads `.github/tidebot.yaml` (or `.yml`) from the repository it is
acting on. Every key is optional.

## Layering

Three layers, lowest precedence first:

1. Built-in defaults.
2. `.github/tidebot.yaml` in the owner's `.github` repository.
3. `.github/tidebot.yaml` in the repository itself.

Objects merge key by key. **Arrays replace.** A repository that writes
`requiredContexts: [a]` gets exactly `[a]`, not the union with the org's list —
narrowing a merge gate has to be possible without editing the org.

An unknown top-level key is an error, not a silent no-op. A layer that fails to
parse is reported and skipped: a typo in one repository does not stop the bot
everywhere else.

Resolved config is cached for five minutes, and invalidated immediately when a
push to the default branch touches a config path.

Inspect what a repository actually resolved to:

```bash
pnpm tidebot config --repo my-org/my-repo
```

## Defaults

A repository with no config file gets:

```yaml
plugins:
  size: true
  area: true
  commands: true
  tide: true
  intake: true
  stale: false
  dependabot: false
  autoApprove: false
  plan: false
  pipeline: false
  triage: false

tide:
  mergeMethod: squash
  requiredLabels: [lgtm, approved]
  blockedLabels: [hold]
  requiredContexts: []
  autoRebaseWhenBehind: true
  dismissLabelsOnPush: [lgtm, approved]
```

Anything needing repository-specific knowledge stays off. A fresh install can
never merge on a check set the repository never declared.

## `plugins`

Master switches. A plugin that is on but unconfigured (`area` with no rules,
`autoApprove` with no rules) does nothing and costs no API calls.

## `size`

```yaml
size:
  thresholds: { xs: 10, s: 50, m: 200, l: 500 }
  labelPrefix: size/
```

Bucketed on `additions + deletions`. Anything above `l` is `xl`.

## `area`

```yaml
area:
  labelPrefix: area/
  rules:
    - prefix: apps/site/
      label: area/site
    - prefix: .github/
      label: area/ci
```

`prefix` is a literal path prefix. Labels under `labelPrefix` that no longer
apply are removed; labels outside it are never touched.

## `commands`

```yaml
commands:
  trustedAssociations: [MEMBER, OWNER, COLLABORATOR]
  updateBranchMethod: merge          # merge | rebase | signed-rebase
  deployWorkflowFile: deploy.yml     # enables /deploy
  deployInputs:
    environment: preview
```

`trustedAssociations` starts with GitHub's `author_association` on the comment.
When `COLLABORATOR` is trusted, Tidebot also accepts current repository write,
maintain, or admin access because review webhooks can report an organisation
member as `CONTRIBUTOR`. Read-only contributors remain untrusted.

`/deploy` and `/plan` do not exist until their workflow file is configured, and
`/help` lists only what this repository can actually run.

## `tide`

```yaml
tide:
  mergeMethod: squash                # merge | squash | rebase
  requiredLabels: [lgtm, approved]
  blockedLabels: [hold]
  requiredContexts: [check]
  autoRebaseWhenBehind: true
  dismissLabelsOnPush: [lgtm, approved]
  policies:
    - name: infra
      matchLabels: [area/infra]
      requiredContexts:
        - OpenTofu / validate
        - OpenTofu / plan
      allowSkippedContexts:
        - OpenTofu / plan
```

`requiredContexts` names check runs exactly as the Checks API reports them
(normally the job name, such as `check`). Legacy commit statuses are consulted
too.

The first policy whose `matchLabels` all match replaces the base check set for
that pull request. `allowSkippedContexts` lets a `skipped` conclusion count as
passing — needed when a workflow's own path filters legitimately skip a job.
`autoMerge: false` on a policy makes Tidebot report the gate without merging.

`dismissLabelsOnPush` withdraws review labels when a push changes what the pull
request proposes. It covers the labels named here plus any the pull request's
matching policy requires. Without it a `/lgtm` stays valid over any subsequent
push.

The comparison is the branch's own diff against its base, not the head sha and
not the pusher, so an "update branch" merge and a clean rebase keep the labels.
That is what allows `autoRebaseWhenBehind` to move a branch it has already
approved. A comparison Tidebot cannot read, including one GitHub truncates at
300 files, counts as changed.

Set it to `[]` to turn it off.

`autoRebaseWhenBehind` only touches pull requests that already carry every
required label and no blocking one.

## `autoApprove`

```yaml
plugins:
  autoApprove: true

autoApprove:
  rules:
    - name: docs
      paths: ['**/*.md', LICENSE, .gitignore]
      excludePaths: ['infra/**']
      requiredContexts: [check]
      blockedLabels: [area/infra]
    - name: generated-content
      authors: ['${bot}']
      paths: ['src/content/generated/**']
      requiredContexts: [check]
      maxChangedLines: 2000
```

Each rule applies `tide.requiredLabels` when it matches. It never merges
directly — Tide's own gate still runs, so a rule cannot bypass a required check
it did not list.

Every configured facet must match; an unset facet is not a constraint. A rule
that constrains neither `authors` nor `paths` is rejected at parse time,
because it would approve every pull request in the repository.

`${bot}` resolves to this App's own `<slug>[bot]` login, and `${slug}` to the
slug alone. Both are resolved at evaluation time, so re-registering the App
under a different name does not require a config change.

Globs support `*` (within a segment), `**` (across segments), and `?`. A
pattern with no wildcard matches the exact path or anything beneath it, so
`infra` and `infra/**` behave the same.

## `dependabot`

```yaml
plugins:
  dependabot: true

dependabot:
  enabled: true
  autoApprove: true
  requiredContexts: [check, dependency review]
  allowMajorUpdates: false
  requireDependenciesLabel: true
  allowedPathPrefixes: [package.json, pnpm-lock.yaml, .github/]
```

Separate from `autoApprove` because it reads the version bump out of the title
and body, and because an unsafe-but-recoverable PR gets a branch update or a CI
re-run rather than nothing.

Hard blockers — a major bump, changed paths outside the list, a blocking label,
a missing `dependencies` label — are left alone.

## `plan`

Reports an infrastructure plan into the pipeline comment. Tidebot never runs
the plan; the workflow does, and brackets its output with markers.

```yaml
plugins:
  plan: true

plan:
  workflowName: Infrastructure       # workflow_run.name
  workflowFile: infra.yml            # enables /plan
  planJobName: OpenTofu / plan
  applyJobName: OpenTofu / apply     # optional; shows the apply's own output
  logBeginMarker: TIDEBOT_PLAN_LOG_BEGIN
  logEndMarker: TIDEBOT_PLAN_LOG_END
  actionsMarker: 'will perform the following actions:'
  noChangesMarker: 'No changes.'
  codeFence: hcl
  heading: Infrastructure plan
```

In the plan job:

```yaml
- run: |
    echo TIDEBOT_PLAN_LOG_BEGIN
    tofu plan -no-color
    echo TIDEBOT_PLAN_LOG_END
```

The defaults suit OpenTofu and Terraform. The markers are configurable for
anything else that produces a plan-shaped diff.

When the same workflow runs on a push to the default branch, Tidebot comments
the apply result on the pull request whose merge commit triggered it.

That comment is a one-line result unless `applyJobName` is set. With it,
Tidebot reads the same markers out of the apply job and includes the output, so
the comment that says production changed also says what changed. It also
reports an apply whose matching jobs were all skipped as **skipped** rather than
the run's conclusion, which is green when nothing was applied:

```yaml
- run: |
    echo TIDEBOT_PLAN_LOG_BEGIN
    tofu apply -auto-approve -no-color
    echo TIDEBOT_PLAN_LOG_END
```

`applyJobName` matches the start of a job name rather than the whole of it. A
matrix job is named `<job> (<value>)`, so a prefix keeps a single job working
and lets a fanned-out one report every leg, each labelled by the name that
distinguishes it. Bodies are fenced, truncated and ANSI-stripped exactly as
plan output is.

## `pipeline`

```yaml
plugins:
  pipeline: true

pipeline:
  deployWorkflowName: Deploy         # workflow_run.name that refreshes the comment
  statusInBody: true                 # mirror the verdict into the PR description
  previewApps:
    - name: Site
      environment: Site Preview      # GitHub deployment environment
      buildCheck: Build / site       # stands in before a deployment exists
      url: https://site-preview.example
```

With no `previewApps` the preview table is omitted entirely rather than
rendered empty. A live deployment's own URL always wins over `url`.

### Where the status appears

Tidebot writes the status to two places:

- **The pull request body**, as a one-line verdict between
  `<!-- tidebot-status-begin -->` and `<!-- tidebot-status-end -->`. Nothing the
  author wrote is touched, and the block stays in view no matter how long the
  conversation grows. Set `statusInBody: false` to leave the description alone.
- **One upserted comment**, carrying the blockers, the failing checks with links
  to their runs, preview deployments, and the plan section.

The body block carries no timestamp. Writing the body raises
`pull_request.edited`, which renders the block again, so the render has to
converge on identical output for identical state.

The comment plugin follows `plugins.commands`, not `plugins.pipeline` — the
preview table is the only part `plugins.pipeline` gates.

## `stale`

```yaml
plugins:
  stale: true

stale:
  daysUntilStale: 14
  daysUntilClose: 7
  staleLabel: stale
  exemptLabels: [hold, pinned, dependencies]
```

Activity is the most recent commit on the branch *or* comment from a human,
whichever is later. Bot comments do not count, and neither does `updated_at` —
both are reset by Tidebot's own pipeline comment and by every CI run, which
would keep an abandoned pull request alive indefinitely.

Commenting on a stale pull request withdraws the label. If the comment lookup
fails, nothing is labelled or closed: a decision to close cannot be made on
evidence Tidebot could not read.

The comment lookup only runs once a pull request is already a candidate by
branch age, so the common path costs no extra API call.

Closing needs a scheduled sweep — see [install.md](install.md#stale-sweeps).

## `triage`

Off by default. When enabled, Tidebot labels issues and pull requests from
the title and copies glance labels from linked issues. Labels are only ever
added; nothing is removed. Size and area labels stay with their own plugins.

```yaml
plugins:
  triage: true

triage:
  titleLabeling: true
  linkedIssues: true
  typePrefix: type/
  statusPrefix: status/
  triageLabel: status/triage
  copyPrefixes: [lane/]
  maxLinkedIssues: 5
```

`titleLabeling` runs on `issues` opened/edited and `pull_request`
opened/edited/reopened. An `edited` event whose title did not change is
skipped. If the item has no label under `typePrefix` yet, Tidebot infers one
from a conventional-commit title prefix (case-insensitive):

| Prefixes | Label |
| --- | --- |
| `feat:`, `feat(`, `feat!`, `feature:`, `feature(`, `design:`, `design(` | `type/feature` |
| `fix:`, `fix(`, `fix!`, `bug:`, `bug(`, `hotfix:`, `hotfix(` | `type/bug` |
| `docs:`, `docs(`, `doc:` | `type/docs` |
| `ci:`, `ci(`, `build:`, `build(` | `type/ci` |
| `refactor:`, `refactor(`, `refactor!`, `perf:`, `perf(` | `type/refactor` |
| `chore:`, `chore(`, `test:`, `test(`, `deps:`, `deps(`, `release:`, `release(` | `type/chore` |

If no prefix matched, legacy labels fill in: `bug` → `type/bug`,
`enhancement` → `type/feature`, `documentation` → `type/docs`,
`dependencies` → `type/chore`. On `issues.opened`, an issue with no label
under `statusPrefix` also gets `triageLabel`.

`titleRules` and `legacyLabels` override the tables above when set. Quote
prefixes that end in `:`, or YAML will read them as mapping keys. Arrays
replace; a repository that writes its own `titleRules` gets exactly that list.

`linkedIssues` runs on `pull_request` opened/edited/reopened. An `edited`
event whose body did not change is skipped. Tidebot reads issue numbers from
the body with
`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s*:?\s+#(\d+)\b`,
deduplicates them, and fetches at most `maxLinkedIssues` items in the same
repository. Pull requests among those links are ignored. Every label under
`copyPrefixes` is copied onto the pull request. If the pull request still has
no `typePrefix` label after title labeling, the first `typePrefix` label from
the linked issues is copied too.

Title labeling runs before linked-issue copy on the same event, so a pull
request opened with both a conventional title and a linked issue keeps the
title's type.

The hosted App must subscribe to the `issues` event. Existing installations
need that event added; `tidebot doctor` reports it when missing. The Actions
workflow template listens for `issues` and for `pull_request.edited`.

## `intake`

```yaml
intake:
  bugLabels: [bug]
  featureLabels: [enhancement]
```

`/bug` and `/feature` on a plain issue create a structured, labelled issue
linked back to the source comment. The comment id is embedded in the generated
issue, so a redelivered webhook finds the existing issue instead of creating a
second one.

## `signedRebase`

```yaml
signedRebase:
  workflowFile: tidebot-rebase.yml
  ref: main                          # defaults to the default branch
```

Only used when `commands.updateBranchMethod` is `signed-rebase`. See
[signed-rebase.md](signed-rebase.md).
