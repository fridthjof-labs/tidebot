import { describe, expect, it } from 'vitest'
import { handleIssue, handlePullRequest } from '../src/core/bot.js'
import { DEFAULT_CONFIG } from '../src/core/config/defaults.js'
import {
  parseConfig,
  parsePartialConfig,
  resolveConfig,
} from '../src/core/config/parse.js'
import {
  linkedIssueLabelsToAdd,
  linkedIssueNumbers,
  titleTriageLabelsToAdd,
  typeLabelFromLegacy,
  typeLabelFromTitle,
} from '../src/core/lib/triage.js'
import {
  applyIssueTriage,
  applyPullRequestTriage,
} from '../src/core/plugins/triage.js'
import { fakeGitHub } from './fake-github.js'
import { config, context, pullRequest } from './helpers.js'

const triage = DEFAULT_CONFIG.triage
const enabled = config({ plugins: { triage: true } })

describe('title type labels', () => {
  it.each([
    ['feat: add search', 'type/feature'],
    ['feat(api): add search', 'type/feature'],
    ['feat!: break search', 'type/feature'],
    ['feature: add search', 'type/feature'],
    ['feature(ui): add search', 'type/feature'],
    ['design: empty state', 'type/feature'],
    ['design(nav): empty state', 'type/feature'],
    ['fix: crash on save', 'type/bug'],
    ['fix(store): crash on save', 'type/bug'],
    ['fix!: drop old API', 'type/bug'],
    ['bug: crash on save', 'type/bug'],
    ['bug(ui): crash on save', 'type/bug'],
    ['hotfix: crash on save', 'type/bug'],
    ['hotfix(api): crash on save', 'type/bug'],
    ['docs: contributing', 'type/docs'],
    ['docs(cli): contributing', 'type/docs'],
    ['doc: contributing', 'type/docs'],
    ['ci: pin actions', 'type/ci'],
    ['ci(release): pin actions', 'type/ci'],
    ['build: bump node', 'type/ci'],
    ['build(deps): bump node', 'type/ci'],
    ['refactor: split parser', 'type/refactor'],
    ['refactor(core): split parser', 'type/refactor'],
    ['refactor!: split parser', 'type/refactor'],
    ['perf: cache labels', 'type/refactor'],
    ['perf(core): cache labels', 'type/refactor'],
    ['chore: tidy scripts', 'type/chore'],
    ['chore(repo): tidy scripts', 'type/chore'],
    ['test: cover triage', 'type/chore'],
    ['test(cli): cover triage', 'type/chore'],
    ['deps: bump yaml', 'type/chore'],
    ['deps(dev): bump yaml', 'type/chore'],
    ['release: 1.2.0', 'type/chore'],
    ['release(cli): 1.2.0', 'type/chore'],
    ['FEAT: add search', 'type/feature'],
    ['Fix(store): crash', 'type/bug'],
  ])('maps %s to %s', (title, label) => {
    expect(typeLabelFromTitle(title, triage.titleRules)).toBe(label)
  })

  it('does not treat a bare word as a conventional prefix', () => {
    expect(typeLabelFromTitle('feature request', triage.titleRules)).toBeNull()
    expect(typeLabelFromTitle('fixed the crash', triage.titleRules)).toBeNull()
  })
})

describe('legacy label fallbacks', () => {
  it.each([
    ['bug', 'type/bug'],
    ['enhancement', 'type/feature'],
    ['documentation', 'type/docs'],
    ['dependencies', 'type/chore'],
  ])('maps %s to %s', (from, to) => {
    expect(typeLabelFromLegacy([from], triage.legacyLabels)).toBe(to)
  })

  it('prefers bug over enhancement when both legacy labels are present', () => {
    expect(
      typeLabelFromLegacy(['enhancement', 'bug'], triage.legacyLabels),
    ).toBe('type/bug')
  })

  it('lets a title prefix win over a legacy label', () => {
    expect(
      titleTriageLabelsToAdd({
        kind: 'pull',
        action: 'opened',
        title: 'feat: new search',
        labels: ['bug'],
        titleChanged: true,
        config: triage,
      }),
    ).toEqual(['type/feature'])
  })
})

describe('title and status labeling decisions', () => {
  it('does not add a type label when one is already present', () => {
    expect(
      titleTriageLabelsToAdd({
        kind: 'pull',
        action: 'opened',
        title: 'fix: crash',
        labels: ['type/docs'],
        titleChanged: true,
        config: triage,
      }),
    ).toEqual([])
  })

  it('adds status/triage on a newly opened issue with no status label', () => {
    expect(
      titleTriageLabelsToAdd({
        kind: 'issue',
        action: 'opened',
        title: 'plain title',
        labels: [],
        titleChanged: true,
        config: triage,
      }),
    ).toEqual(['status/triage'])
  })

  it('does not add status/triage when a status label already exists', () => {
    expect(
      titleTriageLabelsToAdd({
        kind: 'issue',
        action: 'opened',
        title: 'fix: crash',
        labels: ['status/ready'],
        titleChanged: true,
        config: triage,
      }),
    ).toEqual(['type/bug'])
  })

  it('does not add status/triage on pull requests or issue edits', () => {
    expect(
      titleTriageLabelsToAdd({
        kind: 'pull',
        action: 'opened',
        title: 'plain title',
        labels: [],
        titleChanged: true,
        config: triage,
      }),
    ).toEqual([])
    expect(
      titleTriageLabelsToAdd({
        kind: 'issue',
        action: 'edited',
        title: 'plain title',
        labels: [],
        titleChanged: true,
        config: triage,
      }),
    ).toEqual([])
  })
})

describe('linked issue parsing', () => {
  it('finds closing and reference keywords, case-insensitively', () => {
    expect(
      linkedIssueNumbers(
        'Closes #12, fixes: #13, Resolved #14, refs #15. Also close #12.',
        5,
      ),
    ).toEqual([12, 13, 14, 15])
  })

  it('ignores bare issue numbers and unrelated hashes', () => {
    expect(linkedIssueNumbers('See #12 and issue 13', 5)).toEqual([])
  })

  it('caps the number of linked issues', () => {
    expect(
      linkedIssueNumbers(
        'Refs #1, refs #2, refs #3, refs #4, refs #5, refs #6',
        5,
      ),
    ).toEqual([1, 2, 3, 4, 5])
  })
})

describe('linked issue label copy', () => {
  it('copies every lane label and the first type label', () => {
    expect(
      linkedIssueLabelsToAdd(
        [],
        [
          ['lane/api', 'type/bug', 'lane/cli'],
          ['lane/docs', 'type/feature'],
        ],
        triage,
      ),
    ).toEqual(['lane/api', 'lane/cli', 'lane/docs', 'type/bug'])
  })

  it('does not copy a type label when the pull request already has one', () => {
    expect(
      linkedIssueLabelsToAdd(
        ['type/feature'],
        [['lane/api', 'type/bug']],
        triage,
      ),
    ).toEqual(['lane/api'])
  })

  it('does not re-add labels the pull request already carries', () => {
    expect(
      linkedIssueLabelsToAdd(
        ['lane/api', 'type/bug'],
        [['lane/api', 'type/bug']],
        triage,
      ),
    ).toEqual([])
  })
})

describe('triage plugin', () => {
  it('makes no API calls when the plugin is off', async () => {
    const { octokit, requests, spy } = fakeGitHub({
      issues: [{ number: 9, labels: ['lane/api', 'type/bug'] }],
    })
    await applyPullRequestTriage(
      context({ octokit }),
      42,
      pullRequest({
        title: 'feat: search',
        body: 'Closes #9',
      }),
      { action: 'opened' },
    )
    expect(requests).toEqual([])
    expect(spy.addLabels).not.toHaveBeenCalled()
  })

  it('skips title labeling when an edit did not change the title', async () => {
    const { octokit, spy } = fakeGitHub()
    await applyPullRequestTriage(
      context({ octokit, config: enabled }),
      42,
      pullRequest({ title: 'feat: search', body: 'no links' }),
      { action: 'edited', changes: { body: { from: 'old' } } },
    )
    expect(spy.addLabels).not.toHaveBeenCalled()
  })

  it('skips linked-issue fetches when an edit did not change the body', async () => {
    const { octokit, requests, spy } = fakeGitHub({
      issues: [{ number: 9, labels: ['lane/api'] }],
    })
    await applyPullRequestTriage(
      context({ octokit, config: enabled }),
      42,
      pullRequest({ title: 'feat: search', body: 'Closes #9' }),
      { action: 'edited', changes: { title: { from: 'old' } } },
    )
    expect(spy.addLabels).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['type/feature'] }),
    )
    expect(requests.some(({ path }) => path.endsWith('/issues/9'))).toBe(false)
  })

  it('labels from the title before copying a linked issue type', async () => {
    const { octokit, spy } = fakeGitHub({
      labels: { 42: [] },
      issues: [{ number: 9, labels: ['lane/api', 'type/bug'] }],
    })
    await applyPullRequestTriage(
      context({ octokit, config: enabled }),
      42,
      pullRequest({ title: 'feat: search', body: 'Closes #9' }),
      { action: 'opened' },
    )
    expect(spy.addLabels.mock.calls.map((call) => call[0].labels)).toEqual([
      ['type/feature'],
      ['lane/api'],
    ])
  })

  it('copies a linked type when the title did not imply one', async () => {
    const { octokit, spy } = fakeGitHub({
      labels: { 42: [] },
      issues: [{ number: 9, labels: ['lane/api', 'type/bug'] }],
    })
    await applyPullRequestTriage(
      context({ octokit, config: enabled }),
      42,
      pullRequest({ title: 'Search is broken', body: 'Fixes #9' }),
      { action: 'opened' },
    )
    expect(spy.addLabels.mock.calls.map((call) => call[0].labels)).toEqual([
      ['lane/api', 'type/bug'],
    ])
  })

  it('ignores linked pull requests', async () => {
    const { octokit, spy } = fakeGitHub({
      labels: { 42: [], 9: ['lane/api', 'type/bug'] },
      pulls: [
        {
          number: 9,
          title: 'other pr',
          head: { sha: 'abc', ref: 'f' },
        },
      ],
    })
    await applyPullRequestTriage(
      context({ octokit, config: enabled }),
      42,
      pullRequest({ title: 'Search is broken', body: 'Closes #9' }),
      { action: 'opened' },
    )
    expect(spy.addLabels).not.toHaveBeenCalled()
  })

  it('never removes labels the issue already has', async () => {
    const { octokit, spy } = fakeGitHub({
      labels: { 7: ['type/docs', 'status/ready'] },
    })
    await applyIssueTriage(
      context({ octokit, config: enabled }),
      {
        number: 7,
        title: 'feat: rewrite docs',
        body: '',
        labels: [{ name: 'type/docs' }, { name: 'status/ready' }],
        isPullRequest: false,
      },
      { action: 'opened' },
    )
    expect(spy.addLabels).not.toHaveBeenCalled()
    expect(spy.removeLabel).not.toHaveBeenCalled()
  })

  it('adds status/triage on issues.opened', async () => {
    const { octokit, spy } = fakeGitHub({ labels: { 7: [] } })
    await handleIssue(
      context({ octokit, config: enabled }),
      {
        number: 7,
        title: 'plain title',
        body: '',
        labels: [],
        isPullRequest: false,
      },
      { action: 'opened' },
    )
    expect(spy.addLabels).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['status/triage'] }),
    )
  })

  it('does not fetch a linked issue when the body has no links', async () => {
    const { octokit, requests } = fakeGitHub()
    await applyPullRequestTriage(
      context({ octokit, config: enabled }),
      42,
      pullRequest({ title: 'plain title', body: 'no issue links here' }),
      { action: 'opened' },
    )
    expect(requests.filter(({ method }) => method === 'GET')).toEqual([])
  })
})

describe('triage config', () => {
  it('defaults the plugin off so existing repositories stay unchanged', () => {
    expect(parseConfig('').plugins.triage).toBe(false)
  })

  it('rejects an unknown triage key', () => {
    expect(() => parseConfig('triage:\n  typePrefixx: type/')).toThrow(
      /unknown tidebot config key.*triage\.typePrefixx/,
    )
  })

  it('lets a repository override the org triage label and prefixes', () => {
    const org = parsePartialConfig(
      'plugins:\n  triage: true\ntriage:\n  triageLabel: status/needs-triage\n  copyPrefixes: [lane/, track/]',
    )
    const repo = parsePartialConfig('triage:\n  copyPrefixes: [lane/]')
    const merged = resolveConfig(org, repo)
    expect(merged.plugins.triage).toBe(true)
    expect(merged.triage.triageLabel).toBe('status/needs-triage')
    expect(merged.triage.copyPrefixes).toEqual(['lane/'])
  })

  it('replaces titleRules instead of unioning them', () => {
    const org = parsePartialConfig(
      "triage:\n  titleRules:\n    - prefixes: ['feat:']\n      label: type/feature",
    )
    const repo = parsePartialConfig(
      "triage:\n  titleRules:\n    - prefixes: ['fix:']\n      label: type/bug",
    )
    expect(resolveConfig(org, repo).triage.titleRules).toEqual([
      { prefixes: ['fix:'], label: 'type/bug' },
    ])
  })
})

describe('handlePullRequest triage wiring', () => {
  it('applies triage labels on pull_request.opened', async () => {
    const pr = pullRequest({ title: 'fix: crash', body: '' })
    const { octokit, spy } = fakeGitHub({
      labels: { 42: [] },
      pulls: [
        {
          number: 42,
          title: pr.title,
          body: pr.body,
          head: { sha: pr.head.sha, ref: 'feature' },
        },
      ],
    })
    await handlePullRequest(
      context({
        octokit,
        config: config({
          plugins: { triage: true, tide: false, commands: false, size: false },
        }),
      }),
      42,
      pr,
      { action: 'opened' },
    )
    expect(spy.addLabels).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['type/bug'] }),
    )
  })
})
