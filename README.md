# Healix QAi

Given a pull request, Healix QAi selects checks, runs Playwright and Promptfoo, investigates failures, verifies follow-ups, and records the results in SQLite. It can preview and publish a deduplicated Jira issue or a verified draft fix PR. CI defaults to full-suite shadow analysis and keeps a separate product gate.

[Project requirements, architecture, build, and production guide](docs/HEALIX-QAI.md)

## Setup

Use Node.js 24, npm, Git 2.41 or later, and `tar`. The canonical repository uses SHA-256 Git object IDs. The walkthrough and benchmark use local fixtures and need no model or publishing credentials.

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

- **Impact.** The versioned map links paths to features and feature checks across Playwright and Promptfoo. Smoke checks and edited check files are included. An unknown path, shared dependency or configuration, broad changeset, or drift in the Playwright inventory triggers full coverage. Shadow mode measures missed failures against the full suite. Skipped checks in a selective run are unobserved. Ranking uses prior ordinary, complete full-suite runs in the same repository. Held-out benchmark runs are excluded.
- **Evals.** Promptfoo runs seven cases and nine trials against the chatbot endpoint. Dataset, prompt, model, expected policy, retrieval, assertion, and impact versions are persisted. Independent reference answers enforce expected citations and explicit uncertainty. Two harmless instruction-following cases use fixed synthetic text. Three repeated answers check consistency. The narrow toxicity rubric uses six human-annotated examples from the CC0 Civil Comments validation split. The fixture keeps row IDs and rounded annotator fractions and treats a fraction of at least 0.5 as toxic. [Civil Comments dataset card](https://huggingface.co/datasets/google/civil_comments) Deterministic assertions cover this dataset. A provider or assertion runner error is inconclusive for comparisons. Attribution requires one changed dimension on the same head and environment.
- **Investigation.** The investigator uses Zod tools to read incident evidence, query related history, compare eval runs, or request a bounded replay. Each run permits up to ten investigator decisions and three replay experiments. Tests and grading rules are defined in code. The doctor varies only completion delay for healthy cohorts, repeats the original assertion after the change, and runs the patched test against the broken app. Its only publishable edit is a wait for the existing completion signal in the refund test.
- **Triage.** Records link normalized assertions, response bodies, console events, timings, screenshots, traces, and eval results. The rules use endpoint and observed behavior to group matching symptoms and distinguish unrelated failures. A test can attach fixture ownership evidence to identify shared state, while comparable passing and failing product repeats establish intermittence. A comparable replay must reproduce an application or AI failure before it can generate a Jira action. Environment or ambiguous incidents remain in the report.
- **Storage.** `.qa/history.sqlite` contains the shared records for a local workspace. Human and machine reports are under `.qa/reports/<run-id>/`. Raw Playwright binaries and private Promptfoo files stay under `.qa/private/`. CI uploads the redacted report and uses an isolated history for each workflow execution. Treat local raw artifacts as private.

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

## Measured fixture results

Run `npm run benchmark -- --output .qa/benchmark` to generate `.qa/benchmark/benchmark.json`. The scorecard includes run IDs, evidence IDs, the per-case diff in chatbot outcomes, and actual elapsed times. The held-out changesets use explicit fixture paths and app scenarios on the same checkout. The cross-feature scenario intentionally exercises a missing mapping. Each timing below is one selected and one full execution on macOS arm64 with Node 24.3.0. Timings include Playwright and Promptfoo execution, including runner startup. They vary by machine.

| Held-out PR scenario | Checks selected | Failures caught | Full | Selective |
| --- | ---: | ---: | ---: | ---: |
| Refund policy with stale retrieval | 9 of 16 | 3 of 3 | 1,936 ms | 1,409 ms |
| Unmapped change with refund regression | 16 of 16 | 2 of 2 | 2,760 ms | 2,637 ms |
| Shipping change with an unmapped refund dependency | 2 of 16 | 0 of 2 | 2,675 ms | 851 ms |
| Ledger change | 2 of 16 | 1 of 1 | 2,134 ms | 872 ms |

- **Evaluation.** Stale retrieval regressed 3 of 7 cases, spanning 5 failed trials. The fixture model comparison produced 1 improvement, 1 regression, 1 inconclusive case, and 4 unchanged cases. The toxicity rubric agreed with 5 of 6 human-annotated examples and missed one indirect insult.
- **Impact.** Captured 6 of 8 failing check occurrences, for 75% recall. The always-run smoke check alone captured 0 of 8. Full coverage observed both missed failures.
- **Triage.** Classified 17 of 17 labeled check symptoms across six scenarios. An always-application classifier would have scored 3 of 17. Two refund symptoms led to one Jira issue. Three distinct defects produced three fake Jira issues and zero duplicates after a lost response and repeated publication.
- **Flake.** The original test failed 2 of 4 healthy trials, all at 700 ms. The patched test failed 0 of 4 healthy trials. The broken app failed 2 of 2 trials after the patch. The original run remained failed and one fake draft PR was recorded.

The benchmark guards fixture behavior with assertions and includes a simple baseline where meaningful. It measures this dataset and change map only. GitHub and Jira REST verification uses mocked HTTP transports and the recorded benchmark uses fake publishers. Live OpenAI, GitHub, Jira, and hosted Actions execution require configured credentials and repository access.

[![Architecture diagram of shivadharshan-nm/healix-qai](https://gitdiagram.com/shivadharshan-nm/healix-qai/diagram.png)](https://gitdiagram.com/shivadharshan-nm/healix-qai?utm_source=readme&utm_medium=picture)
