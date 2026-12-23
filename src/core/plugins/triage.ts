import type { BotContext } from '../context.js'
import { addLabelsToIssue, fetchIssue } from '../github.js'
import {
  labelNames,
  linkedIssueLabelsToAdd,
  linkedIssueNumbers,
  shouldLabelTitle,
  shouldPropagateLinkedIssues,
  titleTriageLabelsToAdd,
} from '../lib/triage.js'
import type { IssueSnapshot, PullRequest, TriageEvent } from '../types.js'

async function addMissingLabels(
  ctx: BotContext,
  issueNumber: number,
  labels: string[],
): Promise<void> {
  if (labels.length === 0) {
    return
  }
  await addLabelsToIssue(ctx.octokit, ctx.ref, issueNumber, labels)
}

/**
 * Title, legacy, and status labels for one issue or pull request. Uses the
 * payload snapshot so a disabled plugin, an irrelevant action, or an edit
 * that did not touch the title costs no API calls.
 */
export async function applyTitleTriageLabels(
  ctx: BotContext,
  input: {
    kind: 'issue' | 'pull'
    number: number
    title: string | null | undefined
    labels: Array<{ name?: string | null }>
    event?: TriageEvent
  },
): Promise<string[]> {
  if (!ctx.config.plugins.triage || !ctx.config.triage.titleLabeling) {
    return []
  }
  if (!shouldLabelTitle(input.kind, input.event)) {
    // Status labeling is part of title triage and only runs on issues.opened,
    // which shouldLabelTitle already covers.
    return []
  }

  const current = labelNames(input.labels)
  const add = titleTriageLabelsToAdd({
    kind: input.kind,
    action: input.event?.action,
    title: input.title,
    labels: current,
    titleChanged: true,
    config: ctx.config.triage,
  })
  await addMissingLabels(ctx, input.number, add)
  return add
}

/**
 * Copy glance labels from the issues a pull request links to. Title labeling
 * must already have run on this event so a type inferred from the title is
 * not overwritten by a linked issue's type.
 */
export async function applyLinkedIssueLabels(
  ctx: BotContext,
  pullNumber: number,
  pull: PullRequest,
  currentLabels: string[],
  event?: TriageEvent,
): Promise<string[]> {
  if (!ctx.config.plugins.triage || !ctx.config.triage.linkedIssues) {
    return []
  }
  if (!shouldPropagateLinkedIssues(event)) {
    return []
  }

  const numbers = linkedIssueNumbers(
    pull.body,
    ctx.config.triage.maxLinkedIssues,
  )
  if (numbers.length === 0) {
    return []
  }

  const issueLabelLists: string[][] = []
  for (const number of numbers) {
    const issue = await fetchIssue(ctx.octokit, ctx.ref, number)
    if (!issue || issue.isPullRequest) {
      continue
    }
    issueLabelLists.push(labelNames(issue.labels))
  }

  const add = linkedIssueLabelsToAdd(
    currentLabels,
    issueLabelLists,
    ctx.config.triage,
  )
  await addMissingLabels(ctx, pullNumber, add)
  return add
}

/** Title labeling, then linked-issue copy, on one pull request event. */
export async function applyPullRequestTriage(
  ctx: BotContext,
  pullNumber: number,
  pull: PullRequest,
  event?: TriageEvent,
): Promise<void> {
  if (!ctx.config.plugins.triage) {
    return
  }

  const added = await applyTitleTriageLabels(ctx, {
    kind: 'pull',
    number: pullNumber,
    title: pull.title,
    labels: pull.labels,
    event,
  })
  const current = [...labelNames(pull.labels), ...added]
  await applyLinkedIssueLabels(ctx, pullNumber, pull, current, event)
}

/** Title and status labels for a plain issue. Pull requests are ignored. */
export async function applyIssueTriage(
  ctx: BotContext,
  issue: IssueSnapshot,
  event?: TriageEvent,
): Promise<void> {
  if (!ctx.config.plugins.triage || issue.isPullRequest) {
    return
  }

  await applyTitleTriageLabels(ctx, {
    kind: 'issue',
    number: issue.number,
    title: issue.title,
    labels: issue.labels,
    event,
  })
}
