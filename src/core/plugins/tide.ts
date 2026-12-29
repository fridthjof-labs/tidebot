import type { BotContext } from '../context.js'
import {
  fetchPullRequest,
  getChecksForRef,
  getComparedChangedPaths,
  getPullRequestChangedPaths,
  mergePullRequest,
  upsertIssueCommentWithMarker,
} from '../github.js'
import { hasHttpStatus, httpMessage } from '../lib/http.js'
import { autoMergeFailedMarker } from '../lib/markers.js'
import { evaluateTide, maybeRebaseIfBehind, pathsOverlap } from '../lib/tide.js'
import type { CheckRun, MergeMethod, PullRequest, Status } from '../types.js'

const MAX_BASE_ADVANCE_RETRIES = 2
const DEFAULT_BASE_ADVANCE_RETRY_DELAY_MS = 1_500

export type AutoMergeOptions = {
  /** Override the bounded backoff between 405 base-advance rechecks in tests. */
  retryDelayMs?: number
}

/**
 * Expected outcomes, not failures: another merge won the race, the PR closed,
 * or `sha` no longer matches because someone pushed. Each resolves itself —
 * a new push re-runs checks and Tide evaluates the new head.
 */
function isBenignMergeError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }

  const message = httpMessage(error)
  return (
    message.includes('merge already in progress') ||
    message.includes('pull request is not mergeable') ||
    message.includes('head branch was modified') ||
    message.includes('was closed') ||
    hasHttpStatus(error, 409)
  )
}

function isBaseBranchModifiedError(error: unknown): boolean {
  return (
    hasHttpStatus(error, 405) &&
    httpMessage(error).includes('base branch was modified')
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function reportAutoMergeFailure(
  ctx: BotContext,
  pullNumber: number,
  headSha: string,
  detail: string,
): Promise<void> {
  const marker = autoMergeFailedMarker(headSha)
  await upsertIssueCommentWithMarker(
    ctx.octokit,
    ctx.ref,
    pullNumber,
    marker,
    `Auto-merge failed: ${detail}\n\n${marker}`,
    ctx.identity.login,
  )
}

async function retryMergeAfterBaseAdvance(
  ctx: BotContext,
  pullNumber: number,
  initialPr: PullRequest,
  mergeMethod: MergeMethod,
  retryDelayMs: number,
): Promise<void> {
  const approvedSha = initialPr.head.sha
  const initialBaseRef = initialPr.base?.ref ?? null

  for (let attempt = 1; attempt <= MAX_BASE_ADVANCE_RETRIES; attempt++) {
    if (retryDelayMs > 0) {
      await sleep(retryDelayMs)
    }

    const current = await fetchPullRequest(ctx.octokit, ctx.ref, pullNumber)
    const baseRef = current.base?.ref ?? null
    if (
      current.merged ||
      current.state !== 'open' ||
      current.draft ||
      current.head.sha !== approvedSha ||
      !baseRef ||
      (initialBaseRef && baseRef !== initialBaseRef)
    ) {
      return
    }

    if (current.mergeable_state === 'behind') {
      await maybeRebaseIfBehind(
        ctx.branchUpdateOctokit,
        ctx.ref,
        pullNumber,
        current,
        ctx.config,
        ctx.defaultBranch,
        ctx.octokit,
      )
      return
    }

    if (current.mergeable === false) {
      return
    }
    if (current.mergeable === null) {
      continue
    }

    const freshChecks = await getChecksForRef(ctx.octokit, ctx.ref, approvedSha)
    if (
      !evaluateTide(
        current,
        ctx.config.tide,
        freshChecks.checkRuns,
        freshChecks.statuses,
      ).ready
    ) {
      return
    }

    const [prPaths, baseAdvancePaths] = await Promise.all([
      getPullRequestChangedPaths(ctx.octokit, ctx.ref, pullNumber),
      getComparedChangedPaths(ctx.octokit, ctx.ref, approvedSha, baseRef),
    ])

    if (
      prPaths === null ||
      baseAdvancePaths === null ||
      pathsOverlap(prPaths, baseAdvancePaths)
    ) {
      await reportAutoMergeFailure(
        ctx,
        pullNumber,
        approvedSha,
        prPaths === null || baseAdvancePaths === null
          ? `Base branch ${baseRef} moved and changed-file comparison could not prove non-overlapping paths. Update or rebase the branch to re-run checks.`
          : `Base branch ${baseRef} moved with changes overlapping this pull request. Update or rebase the branch to re-run checks.`,
      )
      return
    }

    try {
      await mergePullRequest(
        ctx.octokit,
        ctx.ref,
        pullNumber,
        mergeMethod,
        approvedSha,
      )
      return
    } catch (retryError) {
      if (isBenignMergeError(retryError)) {
        return
      }
      if (
        isBaseBranchModifiedError(retryError) &&
        attempt < MAX_BASE_ADVANCE_RETRIES
      ) {
        continue
      }
      await reportAutoMergeFailure(
        ctx,
        pullNumber,
        approvedSha,
        retryError instanceof Error ? retryError.message : String(retryError),
      )
      return
    }
  }
}

export async function maybeAutoMerge(
  ctx: BotContext,
  pullNumber: number,
  pr: PullRequest,
  preloadedChecks?: { checkRuns: CheckRun[]; statuses: Status[] },
  options: AutoMergeOptions = {},
): Promise<void> {
  if (!ctx.config.plugins.tide) {
    return
  }

  const { checkRuns, statuses } =
    preloadedChecks ??
    (await getChecksForRef(ctx.octokit, ctx.ref, pr.head.sha))

  if (!evaluateTide(pr, ctx.config.tide, checkRuns, statuses).ready) {
    return
  }

  const mergeMethod = ctx.config.tide.mergeMethod
  try {
    await mergePullRequest(
      ctx.octokit,
      ctx.ref,
      pullNumber,
      mergeMethod,
      pr.head.sha,
    )
    // No comment on success. GitHub's merge event already records that Tidebot
    // merged this, with the method and the commit.
  } catch (error) {
    if (isBenignMergeError(error)) {
      return
    }
    if (isBaseBranchModifiedError(error)) {
      await retryMergeAfterBaseAdvance(
        ctx,
        pullNumber,
        pr,
        mergeMethod,
        options.retryDelayMs ?? DEFAULT_BASE_ADVANCE_RETRY_DELAY_MS,
      )
      return
    }

    await reportAutoMergeFailure(
      ctx,
      pullNumber,
      pr.head.sha,
      error instanceof Error ? error.message : String(error),
    )
  }
}
