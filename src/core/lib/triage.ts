import type { BotConfig, TriageEvent } from '../types.js'

/**
 * Same pattern the Heldra workflow used: a closing or reference keyword,
 * optional colon, then `#N`. Case-insensitive; the issue number is captured.
 */
const LINKED_ISSUE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s*:?\s+#(\d+)\b/gi

const PULL_TITLE_ACTIONS = new Set(['opened', 'edited', 'reopened'])
const ISSUE_TITLE_ACTIONS = new Set(['opened', 'edited'])
const LINKED_ISSUE_ACTIONS = new Set(['opened', 'edited', 'reopened'])

export function labelNames(
  labels: Array<{ name?: string | null } | string>,
): string[] {
  return labels
    .map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
    .filter(Boolean)
}

export function hasPrefixedLabel(labels: string[], prefix: string): boolean {
  return labels.some((label) => label.startsWith(prefix))
}

/**
 * True when this event can have changed `field`. `opened` and `reopened`
 * always can; `edited` only when GitHub reported that field in `changes`.
 */
export function eventTouchesField(
  event: TriageEvent | undefined,
  field: 'title' | 'body',
  allowedActions: Set<string>,
): boolean {
  const action = event?.action
  if (!action || !allowedActions.has(action)) {
    return false
  }
  if (action !== 'edited') {
    return true
  }
  return event?.changes != null && field in event.changes
}

export function shouldLabelTitle(
  kind: 'issue' | 'pull',
  event: TriageEvent | undefined,
): boolean {
  return eventTouchesField(
    event,
    'title',
    kind === 'issue' ? ISSUE_TITLE_ACTIONS : PULL_TITLE_ACTIONS,
  )
}

export function shouldPropagateLinkedIssues(
  event: TriageEvent | undefined,
): boolean {
  return eventTouchesField(event, 'body', LINKED_ISSUE_ACTIONS)
}

export function typeLabelFromTitle(
  title: string | null | undefined,
  rules: BotConfig['triage']['titleRules'],
): string | null {
  const lower = (title ?? '').toLowerCase()
  for (const rule of rules) {
    if (
      rule.prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))
    ) {
      return rule.label
    }
  }
  return null
}

export function typeLabelFromLegacy(
  labels: string[],
  legacyLabels: Record<string, string>,
): string | null {
  for (const [from, to] of Object.entries(legacyLabels)) {
    if (labels.includes(from)) {
      return to
    }
  }
  return null
}

/**
 * Labels to add for title and triage. Additive only: an existing `type/*` or
 * `status/*` label is left alone, even when the title now implies another.
 */
export function titleTriageLabelsToAdd(input: {
  kind: 'issue' | 'pull'
  action?: string
  title: string | null | undefined
  labels: string[]
  titleChanged: boolean
  config: BotConfig['triage']
}): string[] {
  const add: string[] = []
  const { config, labels } = input

  if (input.titleChanged && !hasPrefixedLabel(labels, config.typePrefix)) {
    const type =
      typeLabelFromTitle(input.title, config.titleRules) ??
      typeLabelFromLegacy(labels, config.legacyLabels)
    if (type) {
      add.push(type)
    }
  }

  if (
    input.kind === 'issue' &&
    input.action === 'opened' &&
    !hasPrefixedLabel(labels, config.statusPrefix)
  ) {
    add.push(config.triageLabel)
  }

  return add
}

/** Linked issue numbers from a pull request body, unique and capped. */
export function linkedIssueNumbers(
  body: string | null | undefined,
  maxLinkedIssues: number,
): number[] {
  const seen: number[] = []
  const pattern = new RegExp(LINKED_ISSUE.source, LINKED_ISSUE.flags)
  for (const match of (body ?? '').matchAll(pattern)) {
    const number = Number(match[1])
    if (!seen.includes(number)) {
      seen.push(number)
    }
    if (seen.length >= maxLinkedIssues) {
      break
    }
  }
  return seen
}

/**
 * Labels to copy from linked issues. `copyPrefixes` (typically `lane/*`) are
 * copied in full; a `type/*` label is copied only when the pull request still
 * has none after title labeling.
 */
export function linkedIssueLabelsToAdd(
  pullLabels: string[],
  issueLabelLists: string[][],
  config: Pick<BotConfig['triage'], 'typePrefix' | 'copyPrefixes'>,
): string[] {
  const have = new Set(pullLabels)
  const add: string[] = []

  for (const names of issueLabelLists) {
    for (const name of names) {
      if (
        config.copyPrefixes.some((prefix) => name.startsWith(prefix)) &&
        !have.has(name) &&
        !add.includes(name)
      ) {
        add.push(name)
      }
    }
  }

  if (
    !hasPrefixedLabel(pullLabels, config.typePrefix) &&
    !hasPrefixedLabel(add, config.typePrefix)
  ) {
    for (const names of issueLabelLists) {
      const type = names.find((name) => name.startsWith(config.typePrefix))
      if (type) {
        add.push(type)
        break
      }
    }
  }

  return add
}
