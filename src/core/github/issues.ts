import type { Octokit } from '@octokit/rest'
import { hasHttpStatus } from '../lib/http.js'
import type { IssueSnapshot, RepoRef } from '../types.js'

/**
 * One issue or pull request, as the issues API returns it. A missing number
 * is null rather than a throw: a pull request body can name an issue that
 * was deleted or never existed, and that must not fail the rest of labeling.
 */
export async function fetchIssue(
  octokit: Octokit,
  { owner, repo }: RepoRef,
  issueNumber: number,
): Promise<IssueSnapshot | null> {
  try {
    const { data } = await octokit.rest.issues.get({
      owner,
      repo,
      issue_number: issueNumber,
    })
    return {
      number: data.number,
      title: data.title ?? null,
      body: data.body ?? null,
      labels: data.labels.map((label) =>
        typeof label === 'string' ? { name: label } : { name: label.name },
      ),
      isPullRequest: data.pull_request != null,
    }
  } catch (error) {
    if (hasHttpStatus(error, 404)) {
      return null
    }
    throw error
  }
}
