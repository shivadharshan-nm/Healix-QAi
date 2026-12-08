# Healix QAi

Given a pull request, Healix QAi selects checks, runs Playwright and Promptfoo, investigates failures, verifies follow-ups, and records the results in SQLite. It can preview and publish a deduplicated Jira issue or a verified draft fix PR. CI defaults to full-suite shadow analysis and keeps a separate product gate.

[Project guide](docs/HEALIX-QAI.md) · [Use another Playwright project](docs/PROJECT-ADAPTER.md) · [Apache-2.0 license](LICENSE)

![Healix QAi refund app and stale-policy evidence](docs/media/healix-qai.gif)

## Setup

Use Node.js 24.3+ or Node.js 26, npm, Git 2.41 or later, and `tar`. The canonical repository uses SHA-256 Git object IDs. The walkthrough and benchmark use local fixtures and need no model or publishing credentials.

```sh
git clone https://github.com/shivadharshan-nm/Healix-QAi.git
cd Healix-QAi
npm ci
npx playwright install chromium
npm run typecheck
npm test
npm run test:e2e
```

On a Linux runner without Chromium system dependencies, use `npx playwright install --with-deps chromium`. To open Healix QAi, run `npm start` and visit [the local app](http://127.0.0.1:4173).

The refund fixture clock is May 15, 2026. April 15 is day 30 and May 1 is day 14. April 30 is day 15. The baseline approves a 20-day-old order and the candidate denies it. Both policy windows include their last day. `baseline`, `stale`, `slow`, `product`, `ledger`, `environment`, and `ambiguous` are explicit fixture scenarios. The timing race removes one wait in a temporary checkout. The regular browser test waits for the completion signal.

Use `HEALIX_QAI_PORT` to set a different port. Earlier setups can still use `npm run demo:app` and `DEMO_PORT`.

## Working through a PR

Run the Healix QAi walkthrough from a clean checkout. It generates a passing 30-day baseline, a stale-policy candidate, and the verified timing investigation.

```sh
mkdir -p .qa
npm run --silent qa -- walkthrough --output .qa/walkthrough > .qa/walkthrough.json
cat .qa/walkthrough.json
```

The earlier `npm run qa -- demo` command also remains available.

1. Open the reported `report.md` and `report.json` paths. In the stale candidate, the API and browser enforce 14 days. Promptfoo records the chatbot's 30-day answer, the expected citation, the retrieved `refund-v1` document, and the failed assertion. The comparison links the baseline and candidate run IDs.
2. The stale candidate proposes one Jira issue with reproduction steps and evidence for the related eval failures. The timing fixture proposes one draft PR after the same healthy app passes with both delay settings and the patched test still fails against the broken app.
3. Preview the actions, then use the fake publisher to exercise both write paths. Repeat the Jira publish command to confirm it returns the same key. The walkthrough's deliberately failing runs remain failed.

```sh
HEAD_SHA=$(node -p "require('./.qa/walkthrough.json').candidate.run.head")
JIRA_ACTION=$(node -p "require('./.qa/walkthrough.json').jira[0].id")
DRAFT_ACTION=$(node -p "require('./.qa/walkthrough.json').draft[0].id")
npm run qa -- publish --output .qa/walkthrough --repository local/healix-qai --head "$HEAD_SHA" --id "$JIRA_ACTION"
npm run qa -- publish --output .qa/walkthrough --repository local/healix-qai --head "$HEAD_SHA" --id "$JIRA_ACTION" --apply
npm run qa -- publish --output .qa/walkthrough --repository local/healix-qai --head "$HEAD_SHA" --id "$DRAFT_ACTION" --apply
```

For an actual PR, use a clean checkout at the PR head with its base history fetched. `--base` and `--head` take full commit SHAs. A failing primary assertion or execution error produces a nonzero exit code even if a replay passes or a patch verifies.

```sh
npm run qa -- analyze --base "$BASE_SHA" --head "$HEAD_SHA" --repository "$OWNER_REPO"
npm run qa -- analyze --base "$BASE_SHA" --head "$HEAD_SHA" --repository "$OWNER_REPO" --mode selective
npm run qa -- analyze --base "$BASE_SHA" --head "$HEAD_SHA" --repository "$OWNER_REPO" --mode full
```

For a simulated refund-policy PR or unmapped change, use `--path` in place of a Git range. In shadow mode the report computes what selective execution would miss, while executing full coverage.

```sh
npm run qa -- analyze --path healix-qai-app/policies/refund-v2.json --scenario stale
npm run qa -- analyze --path new/refund-adapter.ts --scenario product
```

For model-version comparisons, use the same checkout, dataset, policy, and scoring versions. The explicit model fixtures contain one improvement, one regression, and one intentionally unavailable response. Each evaluation prints its run ID and exits nonzero for its seeded failures.

```sh
npm run qa -- evaluate --model fixture-v1
npm run qa -- evaluate --model fixture-v2
npm run qa -- compare --baseline "$BASELINE_RUN_ID" --candidate "$CANDIDATE_RUN_ID"
npm run qa -- resume --run "$RUN_ID"
npm run benchmark -- --output .qa/benchmark
```

Use the same `--output` for analysis, comparison, resume, and publishing. SQLite checkpoints retain primary execution and completed investigations. Resuming a completed run reconstructs its report from history, including any published keys. Retrying a pending publication performs remote reconciliation.

## Architecture

```text
select → execute → record primary observations → investigate → verify → propose → approve/publish
              ↘ SQLite run, observations, incidents, actions, decisions and checkpoints ↗
```

- **Impact.** The built-in fixture has a versioned map. The external adapter discovers Playwright projects, suites, and test files and applies a user-supplied map. Shadow mode reports proposed misses against full coverage.
- **Evals.** Promptfoo runs 14 cases with five trials apiece in a separate process and directory for each invocation. Deterministic scoring extracts policy facts, eligibility, citations, and uncertainty. Pass rates use Wilson 95% intervals. Semantic agreement is recorded independently of individual trial grades. The toxicity rubric is narrow and agreed with nine of twelve human annotations. [Civil Comments dataset card](https://huggingface.co/datasets/google/civil_comments)
- **Investigation.** The investigator can read evidence, query history, compare evals, or request bounded replays. Normalized test attempts support flake scores on comparable runs. The external adapter can verify two constrained timing edits in five cohorts. Only the refund synchronization patch currently supports automatic draft PRs.
- **Triage.** External tests can attach a stable component, operation, and failure code. The agent groups matching signatures and links the observed evidence. Unknown causes stay unknown unless supported by evidence.
- **Storage.** SQLite keeps observations, normalized test results, and an action ledger. Redacted reports are under `.qa/reports/<run-id>/`. Raw runner artifacts stay local under `.qa/private/`.

Resource-aware worker counts are available through the Playwright adapter. Eval responses are deliberately fetched per trial. A general test-data manager and LLM response cache are outside the current scope.

## Configured providers and publishing

| Setting | Purpose |
| --- | --- |
| `OPENAI_API_KEY`, `--live-model --model "$OPENAI_MODEL"` | Exercise the real chatbot model through the OpenAI SDK provider. |
| `OPENAI_API_KEY`, `--investigator "$OPENAI_MODEL"` | Use a real model to choose investigation tools and hypotheses. The same code enforces the budgets and action policy. |
| `QA_GITHUB_TOKEN` | Repository-scoped GitHub token. Contents write permits the draft branch and the durable Jira claim tag. Pull requests write permits draft PR creation. |
| `QA_JIRA_ORIGIN`, `QA_JIRA_PROJECT`, `QA_JIRA_ISSUE_TYPE_ID` | Jira Cloud site, project key, and numeric issue type ID. |
| `QA_JIRA_EMAIL`, `QA_JIRA_TOKEN` | Jira service account with browse and create permission in the configured project. |
| `QA_TRUSTED_PUBLISH=1`, `QA_PUBLISH_REPOSITORY`, `QA_PUBLISH_HEAD` | Explicit real publication gate binding the approval to a repository and commit. |
| `QA_TARGET_BRANCH`, `QA_EVIDENCE_URL` | Same-repo draft base branch and, when available, the GitHub Actions run URL that hosts the report. |

```sh
npm run qa -- evaluate --live-model --model "$OPENAI_MODEL"
npm run qa -- analyze --base "$BASE_SHA" --head "$HEAD_SHA" --repository "$OWNER_REPO" --publishable
```

In GitHub, configure the `qa-publishing` environment with required reviewers and restrict deployment to the default branch. Dispatch **Healix QAi** on that branch at the approved head, with the comparison base SHA and **apply** off. Review the redacted report and action ID. Dispatch again at the same head with the action ID and **apply** on. The read-only plan job regenerates and validates the action. The protected publish job consumes the plan from that same workflow run. Credentials are scoped to the final publish step.

For a trusted local publishing checkout, use the same configured repository and head for the plan and action, and set the trusted environment values above. A draft PR requires the patch to have verified against the real committed test and the target branch to remain at that exact commit. An explicit `--delay 700` can expose an existing completion race. The synthetic timing fixture is only eligible for fake publication.

```sh
npm run qa -- publish --id "$REVIEWED_ACTION_ID" --repository "$OWNER_REPO" --head "$HEAD_SHA" --real
npm run qa -- publish --id "$REVIEWED_ACTION_ID" --repository "$OWNER_REPO" --head "$HEAD_SHA" --real --apply
```

Each Jira action uses a stable fingerprint label and a GitHub tag claim. The publisher looks up the issue before attempting a write. If a create response is lost or Jira's index lags, retry the same action to look up the issue. A pending claim blocks any second create while the outcome is unknown. If an administrator confirms no issue was created, recovery requires resolving the pending ledger entry and its corresponding claim together. Drafts use an action-specific branch and PR marker to reconcile partial writes.

The REST adapters use the published service interfaces. [Jira Cloud issue create](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) · [Jira enhanced JQL search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/) · [GitHub Git database](https://docs.github.com/en/rest/guides/using-the-rest-api-to-interact-with-your-git-database) · [GitHub pull requests](https://docs.github.com/en/rest/pulls/pulls) · [Promptfoo Node API](https://www.promptfoo.dev/docs/usage/node-package/)

## Measured results

The independent Underscore validation selected **3 of 5** checks and caught the one seeded regression in both shadow and selective modes. The test harness was added to a pinned upstream checkout. [Method and reproduction](docs/PROJECT-ADAPTER.md#independent-validation-on-underscore)

Run `npm run benchmark -- --output .qa/benchmark` for the separate refund **fixture** benchmark. These scenarios exercise the same behavior the fixture rules were written to recognize. They measure coverage on this dataset and change map.

| Fixture change | Checks selected | Failures caught |
| --- | ---: | ---: |
| Stale refund policy | 9 / 23 | 3 / 3 |
| Unmapped change | 23 / 23 | 2 / 2 |
| Shipping edit with a missing refund dependency | 2 / 23 | 0 / 2 |
| Ledger change | 2 / 23 | 1 / 1 |

- **Selection.** Captured 6 of 8 failing check occurrences. Full coverage found both missed failures.
- **Evaluation.** Stale retrieval regressed 3 of 14 cases across 15 failed trials. The scripted model comparison found one improvement, one regression, one inconclusive case, and eleven unchanged cases.
- **Triage.** The refund fixture classified 17 of 17 labeled check symptoms. The simulated publisher created three Jira issues with zero duplicates.
- **Flake.** The original browser check failed 2 of 4 healthy trials. The patched check passed all four and caught 2 of 2 seeded product failures.

The scorecard records individual runs, evidence, and elapsed times. These local timings are exploratory. Live OpenAI, GitHub, and Jira publication require a configured environment. [License](LICENSE)
