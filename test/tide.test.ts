import { describe, expect, it, vi } from 'vitest'
import {
  evaluateTide,
  maybeRebaseIfBehind,
  pathsOverlap,
  resolveTidePolicy,
} from '../src/core/lib/tide.js'
import { maybeAutoMerge } from '../src/core/plugins/tide.js'
import { fakeGitHub } from './fake-github.js'
import { config, context, pullRequest } from './helpers.js'

const GREEN = [
  {
    name: 'Quality / check',
    conclusion: 'success',
    started_at: '2026-01-01T00:00:00Z',
  },
]

const READY = {
  labels: [{ name: 'lgtm' }, { name: 'approved' }],
}

describe('evaluateTide', () => {
  it('is ready with both labels and green checks', () => {
    const decision = evaluateTide(
      pullRequest(READY),
      config({ tide: { requiredContexts: ['Quality / check'] } }).tide,
      GREEN,
      [],
    )
    expect(decision.ready).toBe(true)
  })

  it('ignores unstable, which only restates the non-required checks', () => {
    const decision = evaluateTide(
      pullRequest({ ...READY, mergeable_state: 'unstable' }),
      config({ tide: { requiredContexts: ['Quality / check'] } }).tide,
      GREEN,
      [],
    )
    expect(decision.ready).toBe(true)
  })

  it('still blocks on the other mergeable states', () => {
    const decision = evaluateTide(
      pullRequest({ ...READY, mergeable_state: 'blocked' }),
      config({ tide: { requiredContexts: ['Quality / check'] } }).tide,
      GREEN,
      [],
    )
    expect(decision.reasons).toEqual(['mergeable_state=blocked'])
  })

  it('names every blocker at once', () => {
    const decision = evaluateTide(
      pullRequest({ labels: [{ name: 'hold' }], draft: true }),
      config({ tide: { requiredContexts: ['Quality / check'] } }).tide,
      [],
      [],
    )
    expect(decision.ready).toBe(false)
    expect(decision.reasons).toEqual(
      expect.arrayContaining([
        'PR is draft',
        'blocked by label hold',
        'missing label lgtm',
        'missing passing check Quality / check',
      ]),
    )
  })

  it('applies a label-matched policy with its own contexts', () => {
    const tide = config({
      tide: {
        requiredContexts: ['Quality / check'],
        policies: [
          {
            name: 'infra',
            matchLabels: ['area/infra'],
            requiredContexts: ['Plan'],
            allowSkippedContexts: ['Plan'],
          },
        ],
      },
    }).tide

    const policy = resolveTidePolicy(
      pullRequest({ labels: [{ name: 'area/infra' }] }),
      tide,
    )
    expect(policy.policyName).toBe('infra')
    expect(policy.requiredContexts).toEqual(['Plan'])
  })
})

describe('maybeRebaseIfBehind', () => {
  const octokit = {} as never

  it('does nothing for a PR that is not behind', async () => {
    const rebased = await maybeRebaseIfBehind(
      octokit,
      { owner: 'acme', repo: 'widget' },
      1,
      pullRequest({ ...READY, mergeable_state: 'clean' }),
      config(),
      'main',
    )
    expect(rebased).toBe(false)
  })

  it('does nothing without full merge intent', async () => {
    const rebased = await maybeRebaseIfBehind(
      octokit,
      { owner: 'acme', repo: 'widget' },
      1,
      pullRequest({ labels: [{ name: 'lgtm' }], mergeable_state: 'behind' }),
      config(),
      'main',
    )
    expect(rebased).toBe(false)
  })

  it('updates an approved PR that is behind', async () => {
    const updateBranch = vi.fn().mockResolvedValue({ data: {}, status: 202 })
    const rebased = await maybeRebaseIfBehind(
      { rest: { pulls: { updateBranch } } } as never,
      { owner: 'acme', repo: 'widget' },
      1,
      pullRequest({ ...READY, mergeable_state: 'behind' }),
      config(),
      'main',
    )
    expect(rebased).toBe(true)
    expect(updateBranch).toHaveBeenCalledOnce()
  })
})

describe('pathsOverlap', () => {
  it('treats distinct paths and sibling prefixes as disjoint', () => {
    expect(
      pathsOverlap(
        ['src/features/chat/Composer.svelte', 'crates/daemon/src/lib.rs'],
        ['VERSION', 'frontend/package.json', 'src/features/chat-other/View.ts'],
      ),
    ).toBe(false)
  })

  it('detects exact matches and file-vs-directory prefix collisions', () => {
    expect(
      pathsOverlap(['src/core/plugins/tide.ts'], ['src/core/plugins/tide.ts']),
    ).toBe(true)
    expect(pathsOverlap(['crates/store'], ['crates/store/src/lib.rs'])).toBe(
      true,
    )
    expect(pathsOverlap(['/crates/store/src/lib.rs'], ['crates/store/'])).toBe(
      true,
    )
  })
})

describe('maybeAutoMerge 405 base-advance retry', () => {
  const BASE_MODIFIED = {
    status: 405,
    message: 'Base branch was modified. Review and try the merge again.',
  }

  const tideConfig = config({
    tide: {
      requiredContexts: ['Quality / check'],
    },
  })

  it('retries and merges when head, approvals, required checks and disjoint paths still hold', async () => {
    const pr = pullRequest(READY)
    const { octokit, db, spy } = fakeGitHub({
      labels: { 1: ['lgtm', 'approved'] },
      checkRuns: GREEN,
      changedPaths: ['src/features/chat/Pane.svelte'],
      compare: {
        [`${pr.head.sha}...main`]: [
          { filename: 'VERSION', status: 'modified' },
          { filename: 'frontend/package.json', status: 'modified' },
        ],
      },
      pulls: [
        {
          number: 1,
          mergeable: null,
          mergeable_state: 'clean',
          base: { ref: 'main' },
          head: { sha: pr.head.sha, ref: pr.head.ref },
        },
      ],
      mergeOutcomes: [() => BASE_MODIFIED],
    })

    // First retry sees mergeable=null while GitHub recomputes; flip to true
    // after the first pulls.get so the second bounded check completes the merge.
    let gets = 0
    const origFetch = octokit.rest.pulls.get.bind(octokit.rest.pulls)
    vi.spyOn(octokit.rest.pulls, 'get').mockImplementation((async (
      ...args: Parameters<typeof origFetch>
    ) => {
      const response = await origFetch(...args)
      gets += 1
      if (gets === 1) {
        db.pulls[0]!.mergeable = true
      }
      return response
    }) as typeof origFetch)

    await maybeAutoMerge(
      context({ octokit, config: tideConfig }),
      1,
      pr,
      { checkRuns: GREEN, statuses: [] },
      { retryDelayMs: 0 },
    )

    expect(spy.merge).toHaveBeenCalledTimes(2)
    expect(spy.merge).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ pull_number: 1, sha: pr.head.sha }),
    )
    expect(spy.createComment).not.toHaveBeenCalled()
  })

  it('refuses to retry when head sha moved after the 405', async () => {
    const pr = pullRequest(READY)
    const { octokit, db, spy } = fakeGitHub({
      labels: { 1: ['lgtm', 'approved'] },
      checkRuns: GREEN,
      changedPaths: ['src/a.ts'],
      compare: { [`${pr.head.sha}...main`]: [{ filename: 'src/b.ts' }] },
      pulls: [
        {
          number: 1,
          mergeable: true,
          mergeable_state: 'clean',
          base: { ref: 'main' },
          head: { sha: pr.head.sha, ref: pr.head.ref },
        },
      ],
      mergeOutcomes: [
        () => {
          db.pulls[0]!.head.sha = 'new-unreviewed-sha'
          return BASE_MODIFIED
        },
      ],
    })

    await maybeAutoMerge(
      context({ octokit, config: tideConfig }),
      1,
      pr,
      { checkRuns: GREEN, statuses: [] },
      { retryDelayMs: 0 },
    )

    expect(spy.merge).toHaveBeenCalledOnce()
    expect(spy.createComment).not.toHaveBeenCalled()
  })

  it('refuses to retry when approval or required checks are no longer satisfied', async () => {
    const pr = pullRequest(READY)
    const { octokit, db, spy } = fakeGitHub({
      labels: { 1: ['lgtm', 'approved'] },
      checkRuns: GREEN,
      changedPaths: ['src/a.ts'],
      compare: { [`${pr.head.sha}...main`]: [{ filename: 'src/b.ts' }] },
      pulls: [
        {
          number: 1,
          mergeable: true,
          mergeable_state: 'clean',
          base: { ref: 'main' },
          head: { sha: pr.head.sha, ref: pr.head.ref },
        },
      ],
      mergeOutcomes: [
        () => {
          db.labels[1] = ['lgtm']
          return BASE_MODIFIED
        },
      ],
    })

    await maybeAutoMerge(
      context({ octokit, config: tideConfig }),
      1,
      pr,
      { checkRuns: GREEN, statuses: [] },
      { retryDelayMs: 0 },
    )

    expect(spy.merge).toHaveBeenCalledOnce()
    expect(spy.createComment).not.toHaveBeenCalled()
  })

  it('refuses to retry and explains when base-branch changes overlap the PR', async () => {
    const pr = pullRequest(READY)
    const { octokit, spy } = fakeGitHub({
      labels: { 1: ['lgtm', 'approved'] },
      checkRuns: GREEN,
      changedPaths: ['frontend/package.json', 'frontend/src/App.svelte'],
      compare: {
        [`${pr.head.sha}...main`]: [
          {
            filename: 'frontend/package.json.bak',
            previous_filename: 'frontend/package.json',
            status: 'renamed',
          },
        ],
      },
      pulls: [
        {
          number: 1,
          mergeable: true,
          mergeable_state: 'clean',
          base: { ref: 'main' },
          head: { sha: pr.head.sha, ref: pr.head.ref },
        },
      ],
      mergeOutcomes: [() => BASE_MODIFIED],
    })

    await maybeAutoMerge(
      context({ octokit, config: tideConfig }),
      1,
      pr,
      { checkRuns: GREEN, statuses: [] },
      { retryDelayMs: 0 },
    )

    expect(spy.merge).toHaveBeenCalledOnce()
    expect(spy.createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('changes overlapping this pull request'),
      }),
    )
  })

  it('hands off to branch update without failing when refetched state is behind', async () => {
    const pr = pullRequest(READY)
    const { octokit, spy } = fakeGitHub({
      labels: { 1: ['lgtm', 'approved'] },
      checkRuns: GREEN,
      changedPaths: ['src/a.ts'],
      pulls: [
        {
          number: 1,
          mergeable: true,
          mergeable_state: 'behind',
          base: { ref: 'main' },
          head: { sha: pr.head.sha, ref: pr.head.ref },
        },
      ],
      mergeOutcomes: [() => BASE_MODIFIED],
    })

    await maybeAutoMerge(
      context({
        octokit,
        branchUpdateOctokit: octokit,
        config: config({
          tide: {
            autoRebaseWhenBehind: true,
            requiredContexts: ['Quality / check'],
          },
        }),
      }),
      1,
      pr,
      { checkRuns: GREEN, statuses: [] },
      { retryDelayMs: 0 },
    )

    expect(spy.merge).toHaveBeenCalledOnce()
    expect(spy.updateBranch).toHaveBeenCalledOnce()
    expect(spy.createComment).not.toHaveBeenCalled()
  })
})
