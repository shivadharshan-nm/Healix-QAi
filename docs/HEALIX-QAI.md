# Healix QAi project guide

| Project detail | Value |
| --- | --- |
| Product | Healix QAi |
| Canonical repository | [shivadharshan-nm/Healix-QAi](https://github.com/shivadharshan-nm/Healix-QAi) |
| Package | `healix-qai` 1.0.0, private npm package |
| Production runtime | GitHub Actions jobs and the Node.js CLI |
| Intended readers | QA engineers, maintainers, and release approvers |

Healix QAi turns a Git change into a release assessment. It runs browser, API, and chatbot checks, records evidence, investigates failures, and verifies follow-up actions. A release approver can publish a confirmed Jira issue or a narrow GitHub draft fix. The included refund app supplies reproducible scenarios with a fixed clock and synthetic data.

## 1. Requirements and acceptance

| ID | Requirement | Acceptance evidence |
| --- | --- | --- |
| R1 | Evaluate chatbot groundedness, expected citations, uncertainty, consistency, harmless instruction handling, toxicity, and model regressions | The stale fixture answers 30 days, cites `refund-v1`, and fails three cases that expect the active 14-day policy. Model comparisons identify improvements, regressions, and inconclusive cases. |
| R2 | Investigate flaky tests with controlled replays and verify a narrow fix | The early browser assertion reproduces under a 700 ms delay. Waiting for the completion signal passes healthy replays and still catches the deliberately broken refund outcome. |
| R3 | Select relevant checks, explain coverage, and measure misses before relying on selection | A refund policy edit selects nine relevant checks. An unmapped path runs all 23. Shadow runs identify failures that selective runs would miss. |
| R4 | Triage and group failures with evidence, then publish eligible issues once | A common refund defect groups its API and browser symptoms. The ledger defect keeps a separate identity. An interrupted publish resolves to the original Jira key when the remote write succeeds. |
| R5 | Keep release results tied to primary checks | A primary failure returns a nonzero exit code. Experiment outcomes and draft fixes appear as separate records. |
| R6 | Support local reproduction and recovery | Fixture runs need no credentials. SQLite stores run IDs, versions, evidence, decisions, and action state. `resume` reads from persisted checkpoints. |
| R7 | Require explicit authority for external writes | Routine PR jobs have read access. A trusted publish job validates the repository, commit, action, and incident before a write. |
| R8 | Report the limits of the evidence | Reports mark fixture runs, skipped checks, inconclusive comparisons, and ambiguous causes. Live provider verification and fixture measurements are tracked separately. |

## 2. Architecture

```mermaid
flowchart TD
    A["Local CLI or GitHub Actions"] --> B["Validate Git range and select checks"]
    B --> C["Run Playwright API and browser checks"]
    B --> D["Run Promptfoo chatbot evaluations"]
    C --> E["Collect primary observations"]
    D --> E
    E --> F["Classify and group incidents"]
    F --> G["Bounded investigator and controlled replay"]
    G --> H["Verify evidence or a proposed patch"]
    H --> I["Redacted report and action preview"]
    E --> J[("SQLite history")]
    H --> J
    I --> K{"Explicit approval"}
    K -->|Approved Jira action| L["Jira Cloud"]
    K -->|Approved draft action| M["GitHub REST"]
    L --> J
    M --> J
```

The orchestrator uses deterministic rules to select tests and decide which actions are eligible. The investigator can read approved evidence, ask for comparable history, compare eval runs, and request a replay through validated tool calls. A fixture investigator runs by default. An optional OpenAI investigator uses the same tool contract. Application code enforces the limits of ten investigation decisions and three replay experiments per run.

The built-in walkthrough runs Playwright and Promptfoo against a loopback app. The external adapter uses the target checkout’s existing Playwright configuration and discovered inventory. [External project guide](PROJECT-ADAPTER.md) Playwright supplies browser outcomes, API payloads, console events, screenshot references, and trace references. Promptfoo runs 14 versioned cases with five trials apiece. It reports Wilson 95% intervals and semantic agreement separately from trial grades. Provider or assertion execution errors yield inconclusive comparisons. A model, prompt, or retrieval change is attributed only when the relevant comparison holds other recorded dimensions constant.

The selector always includes smoke checks and directly edited tests. Shared or unmapped files, a changeset of more than eight paths, or drift between the Playwright inventory and map triggers full coverage. Shadow mode reports a selection and executes the full suite. Full mode executes every available check in scope. Selective mode executes the chosen checks unless fallback applies. Coverage reports leave skipped observations unobserved. Historical ranking uses eligible ordinary full-suite runs in the same local store. Held-out benchmark runs do not influence it.

### Source layout

| Path | Responsibility |
| --- | --- |
| [`agent/cli.ts`](../agent/cli.ts) | CLI routing, configuration, Git range and publishing inputs |
| [`agent/workflow/`](../agent/workflow/) | Orchestration, schemas, investigator tools, checkpoints, publishing policy, and reports |
| [`agent/impact/`](../agent/impact/) | Feature map, deterministic selection, history ranking, and recall measurement |
| [`agent/triage/`](../agent/triage/) | Evidence-backed classification, incident fingerprints, and issue previews |
| [`agent/flake/`](../agent/flake/) | Isolated Git checkout, replay cohorts, and completion-signal patch verification |
| [`agent/integrations/`](../agent/integrations/) | Playwright, Promptfoo, OpenAI, SQLite, GitHub and Jira Cloud adapters |
| [`healix-qai-app/`](../healix-qai-app/) | Refund UI, refund and chat APIs, policy documents, and explicit defect scenarios |
| [`evals/`](../evals/) and [`tests/`](../tests/) | Eval cases, assertions, reference answers, and product and agent checks |
| [`benchmark/`](../benchmark/) | Scenario definitions, labels, regression comparisons, and structured scorecard |
| [`.github/workflows/qa-release.yml`](../.github/workflows/qa-release.yml) | Product gate, PR shadow runs, benchmark, trusted plan, and publish jobs |

### Records and artifacts

| Record | Identity and contents |
| --- | --- |
| Run | UUID, repository, base and head SHAs, mode, environment, configuration versions, selected and skipped checks, outcome |
| Observation | Observation ID and run ID, check and attempt, expected and actual results, elapsed time, evidence references |
| Incident | Fingerprint scoped to its run, probable cause, confidence, verification state, linked observation IDs, optional external key |
| Action | Stable action ID, repository, approved commit, proposed operation, status, result URL and key when published |
| Decision and checkpoint | Tool choices, concise rationale, evidence IDs, and saved execution or investigation progress |

SQLite stores record bodies and indexed test attempts in `.qa/history.sqlite` with write-ahead logging. Flake scores use comparable attempts and exclude the controlled patch cohorts. An action may link to multiple runs, which lets overlapping findings refer to the same action. Reports live at `.qa/reports/<run-id>/report.md` and `report.json`. Raw Playwright and Promptfoo artifacts are kept in the local `.qa/private/` tree. Hosted runs retain the uploaded reports and, in the trusted path, the plan and action receipt. Each hosted analysis starts with its own history.

## 3. Technology stack

| Technology | Version or interface | Use |
| --- | --- | --- |
| Node.js | Node 24.3+ in the 24 line or Node 26 | CLI, loopback HTTP fixture, child processes, and built-in `node:sqlite` |
| TypeScript / tsx | 5.9.3 / 4.23.15 | Typed code, standalone type checking, and direct TypeScript execution |
| npm | Lockfile-based install | Reproducible dependency resolution through `npm ci` |
| Zod | 4.6.7 | Configuration validation, persisted record schemas, typed tool arguments, and API response validation |
| Playwright / Chromium | Playwright 1.65.2 and its managed browser | API checks, browser workflows, controlled replays, screenshots, and traces |
| Promptfoo | 0.126.0 | Versioned evaluation execution with deterministic assertions |
| OpenAI SDK | 7.71.0, optional | Model calls through the provider interface |
| Git and GitHub Actions | Git 2.41 or later for cloning and pinned Actions revisions | Commit range, isolated checkout, reproducible CI, and access separation |
| GitHub and Jira Cloud | GitHub REST and Jira Cloud REST v3 | Draft PRs, durable claims, issue creation, and reconciliation |

The dependency lockfile is authoritative for exact resolved versions. `tsc --noEmit` checks types and the CLI runs directly with Node and `tsx`. The repository can run in CI without building a separate application bundle or deploying a web service.

## 4. Build and verification

### Install and run

```sh
git clone https://github.com/shivadharshan-nm/Healix-QAi.git
cd Healix-QAi
npm ci
npx playwright install chromium
npm run typecheck
npm test
npm run test:e2e
npm run qa -- walkthrough
npm run benchmark -- --output .qa/benchmark
```

Use `npx playwright install --with-deps chromium` on Linux when system packages are missing. The walkthrough, evals, and benchmark need a loopback listener. Start the Healix QAi app with `npm start` and open [localhost on port 4173](http://127.0.0.1:4173). The refund fixture clock is May 15, 2026. An order from May 1 is on day 14 and an order from April 30 is on day 15. The baseline uses a 30-day window.

### Analyze a pull request

Use a clean checkout of the head commit with enough Git history to resolve the merge base. Both arguments take full hexadecimal commit IDs. The canonical repository uses 64-character SHA-256 IDs, and Healix QAi also accepts 40-character SHA-1 IDs for compatible local checkouts. [GitHub repository object formats](https://docs.github.com/en/repositories/creating-and-managing-repositories/about-repositories#about-sha-256-repositories)

```sh
npm run qa -- analyze --base "$BASE_SHA" --head "$HEAD_SHA" \
  --repository shivadharshan-nm/Healix-QAi --mode shadow
```

Use the report to compare proposed checks with executed checks, follow observation IDs into the evidence, and review any proposed action. The CLI marks seeded failures as failures even when verification proves the fix is sound. For exact fixture publishing and eval comparison commands, see [the README walkthrough](../README.md#working-through-a-pr).

### Change checklist for contributors

- Give each new check a stable ID and update the feature map. Check shadow results before trusting a narrower selection.
- Version the dataset, policy, prompt, scoring, or map when its contract changes. Compare the same eval cases using recorded run IDs and versions.
- Run the product gate and held-out benchmark before changing acceptance rules or replay conditions. Preserve the assertion that catches the product bug.
- When touching publication, test interrupted and overlapping calls and confirm that the repo, SHA, and incident checks still hold.

## 5. Production rollout and operation

Production execution runs in GitHub Actions in the canonical repository. The refund app starts on loopback for the lifetime of a QA run. Customer payments and production refund processing are outside the scope of this fixture.

### Job responsibilities

| Job | Trigger | Behavior |
| --- | --- | --- |
| Product checks | Pull request and push to `main` | Installs pinned dependencies, type-checks, runs agent tests, and executes the full Playwright product gate. |
| QA shadow full-suite comparison | Pull request | Checks out the PR head, executes full coverage, and publishes the redacted report and selection comparison. |
| Held-out fixture benchmark | Push to `main` | Runs the seeded scenarios, mock publication, scores, and timing comparisons. |
| Preview actions for an approved commit | Manual dispatch on the default branch | Verifies the supplied head against the dispatched commit and builds a read-only plan and preview. |
| Publish the approved QA action | Manual dispatch with an action ID and `apply` enabled | Uses the trusted environment and that dispatch's plan to execute the reviewed action. |

### Configure real publishing

1. Enable GitHub Actions for the repository and configure the independent **Product checks** status as a branch protection check after its first successful run. Keep the shadow comparison enabled so cross-feature misses remain visible.
2. Create the `qa-publishing` environment before enabling actual writes. Restrict deployments to `main` and configure required reviewers. Protect the workflow and source on `main` through repository review settings. [GitHub environment configuration](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
3. Populate environment variables and secrets for the action types you plan to enable. For the built-in GitHub token, repository settings control whether Actions may create pull requests. A separately scoped GitHub token can be supplied in the protected environment. [GitHub Actions repository settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)
4. Dispatch **Healix QAi** from `main` with the reviewed head SHA and its comparison base, with `apply` disabled. Review the plan and copy the action ID. Dispatch again while the approved head is current, supply that action ID, and enable `apply`. The protected publish step reconciles the action and records its receipt.

| Configuration | Where it belongs | Use |
| --- | --- | --- |
| `QA_JIRA_ORIGIN`, `QA_JIRA_PROJECT`, `QA_JIRA_ISSUE_TYPE_ID` | Protected environment variables | Jira Cloud site, project, and issue type |
| `QA_JIRA_EMAIL`, `QA_JIRA_TOKEN` | Protected environment secrets | Service account with Jira browse and create permission |
| `QA_GITHUB_TOKEN` | Protected environment secret when supplying an explicit token | GitHub contents write for claim tags and draft branches, plus pull requests write for draft creation |
| `QA_TRUSTED_PUBLISH`, `QA_PUBLISH_REPOSITORY`, `QA_PUBLISH_HEAD`, `QA_TARGET_BRANCH` | Set by the trusted workflow | Binds the write to the intended repository, approved SHA, and target branch |
| `QA_EVIDENCE_URL` | Set by the report-producing workflow | Links report evidence to the GitHub Actions run |
| `OPENAI_API_KEY` | Trusted operator environment for configured CLI runs | Optional live model calls via `--live-model --model` or `--investigator` |

The normal workflow uses fixture models. It leaves live model checks as a configured operation. The public repository's report artifacts should contain reviewable, redacted evidence. Keep credentials and raw customer or operational data outside fixture inputs and artifact uploads.

### Recovery and support

| Condition | Operator response |
| --- | --- |
| Primary check fails | Review the actual result and evidence ID. Use successful retries as investigation evidence. Resolve the product failure before accepting the release. |
| Selector misses a failure | Keep shadow or full coverage for the affected scope. Add the corresponding feature dependency and repeat the held-out comparison. |
| Eval response is inconclusive | Check runner or provider errors and compare matching cases on the same configuration. Retest before attributing a regression. |
| Analysis is interrupted | From the same checkout and output directory, run `npm run qa -- resume --run "$RUN_ID"`. The run resumes from its stored checkpoint. |
| Jira create response is interrupted | Retry the same approved action. Jira is searched for the same fingerprint label and the durable GitHub claim blocks a second create while the original result is unresolved. |
| Draft publication is interrupted | Retry the same action. The publisher checks the action-specific branch and existing draft marker. A target branch that has moved requires a newly verified plan. |
| Hosted checks fail to start | Inspect run permissions, dependency installation, browser setup, and the Git checkout. Run the offline command sequence to separate runner failures from application failures. |

For local recovery, retain the SQLite history and the corresponding reports together. Make a database backup with SQLite-aware tooling or copy a closed, checkpointed database. Preserve Jira claim tags and action receipts across workflow rollbacks because those records support safe reconciliation.

## 6. Measured results and readiness

These measurements come from the seeded refund fixture. Selection and triage scores describe the behavior checked by this benchmark. The [separate Underscore validation](PROJECT-ADAPTER.md#independent-validation-on-underscore) used a pinned upstream project with an added Playwright harness and one local seeded regression. Its adapter selected 3 of 5 checks with 1 of 1 regression observed in shadow and selective runs.

| Fixture changeset | Checks selected | Failures caught |
| --- | ---: | ---: |
| Refund policy with stale retrieval | 9 / 23 | 3 / 3 |
| Unmapped path with refund regression | 23 / 23 | 2 / 2 |
| Shipping edit with missing refund dependency | 2 / 23 | 0 / 2 |
| Ledger change | 2 / 23 | 1 / 1 |

| Measurement | Result | Operational implication |
| --- | --- | --- |
| Selection recall | 6 of 8 failing check occurrences, or 75%. Smoke-only captured 0 of 8. | Keep full-suite shadow coverage for release checks while the cross-feature gap is present. |
| Chatbot regressions | Stale policy failed 3 of 14 cases across fifteen failed trials. The model comparison found 1 improvement, 1 regression, 1 inconclusive case, and 11 unchanged. | Keep recorded prompt, document, model and scoring versions with the comparison. |
| Toxicity rubric | Agreed on 9 of 12 human-annotated examples. It missed three examples of insulting language. | Use this narrow rubric for the documented fixture scope. [Civil Comments annotations](https://huggingface.co/datasets/google/civil_comments) |
| Failure classification | 17 of 17 labeled check symptoms across six scenarios. The always-application baseline scored 3 of 17. | Review production evidence before approving an action. The sample measures fixture coverage. |
| Jira deduplication | Three fake Jira issues for three distinct defects, with zero duplicates after interrupted and repeated publication. | Use the same action ID for retries so reconciliation can find the existing receipt. |
| Flaky browser check | Failed 2 of 4 healthy trials before the fix and 0 of 4 after it. The patched check caught 2 of 2 seeded product failures. | Retain the same replay conditions and broken-app probe when reviewing a synchronization fix. |

Local verification covered fifteen unit and mocked REST tests, nine normal Playwright checks, a clean npm install, a real local Git range, and patch applicability with Git. Mocked GitHub and Jira calls exercise publication and recovery. Repository access, hosted CI execution, live model calls, and live Jira or draft publishing each have separate verification requirements. [Open the repository's Actions runs](https://github.com/shivadharshan-nm/Healix-QAi/actions) for current hosted check status.

## 7. Maintenance

The repository uses [Apache-2.0](../LICENSE). Dependabot checks pinned GitHub Actions weekly. Healix QAi is a GitHub and CLI QA project. Zapcom distributes a similarly named MCP tool as a separate project. [Healix MCP](https://healix.zapcom.ai/)

Node 24.3 reports `node:sqlite` as experimental. Node promoted it to release candidate in 24.15. The agent tests and fixture evaluation were also exercised on Node 26.14.0. [Node 24.15 release notes](https://nodejs.org/en/blog/release/v24.15.0)
