# Use Healix QAi in another Playwright project

Use a trusted checkout with its own Playwright dependencies and config. The adapter discovers tests from that checkout's Playwright inventory, then matches project-relative files to features. Playwright remains responsible for starting the app and preparing its test data.

```sh
npm run qa -- analyze --project-root /path/to/checkout --adapter /path/to/adapter.json \
  --repository OWNER/REPO --base "$BASE_SHA" --head "$HEAD_SHA" --mode shadow
```

Copy the [Underscore adapter](../benchmark/external/underscore.adapter.json) and edit the config for your checkout.

| Field | Purpose |
| --- | --- |
| `version` | Identifies this feature map in run history. Bump it when the selection contract changes. |
| `playwrightConfig` | Config path relative to the project root. The project's Playwright installation is used. |
| `features` | IDs with source path globs and test file globs. Smoke checks and modified test files are included. Checks outside the mapping are included conservatively. |
| `smoke`, `shared` | Test globs always selected, and source globs for shared changes that require full coverage. |
| `workers`, `maxWorkers` | An explicit worker count or `auto`, which is bounded by available CPU, one-minute load average, available memory, and the configured ceiling. The fixture uses one worker to control replay conditions. |
| `baseURL`, `passEnvironment` | Optional `QA_TARGET` value and explicitly forwarded environment-variable names. Playwright's config can handle its base URL and web server directly. |
| `patch` | Optional timing experiment, described below. |

A check may attach a `qa-observation` JSON body with its explicit `expected`, `actual`, and `failure` fields. Give each failure a stable component, operation, and code. Matching evidence can then reproduce and group a fault without the refund classifiers. A generic assertion without enough evidence remains `unknown`. Adding `--investigator "$OPENAI_MODEL"` to a configured run enables a model to suggest a bounded replay and record a hypothesis. The hypothesis alone cannot confirm or publish an issue.

```js
await testInfo.attach('qa-observation', {
  contentType: 'application/json',
  body: JSON.stringify({
    expected: 'batch preserves the remainder',
    actual: 'last item omitted',
    failure: {
      component: 'arrays',
      operation: 'chunk',
      code: 'remainder-preservation',
      category: 'application',
      reproduction: ['Call chunk([1, 2, 3], 2).'],
    },
  }),
})
```

## Flake history and patch experiments

The report shows checks with both passes and failures among at most 40 recent attempts at the same repository, head, environment, fixture scenario, and impact-map version. Three comparable attempts are required. The score is `4 × pass rate × failure rate`; a higher score indicates more mixed outcomes. Controlled patch cohorts are excluded from the historical score, and mixed outcomes alone do not establish a test defect.

An adapter can declare a `patch` with the report's exact `checkId`, a project-relative test `file`, the `line` to inspect, and a `rule` of `missing-await` or `hard-wait`. The hard-wait rule also takes a `readinessSelector` for an observable UI signal. The rules edit one supported Playwright call, leaving behavioral assertions in place. The project's local test setup must implement the `QA_EXPERIMENT` values `fast`, `slow`, and `broken`. A slow pre-patch failure must attach category `test`; a broken post-patch failure must attach category `application`. Each of the five cohorts runs twice on an isolated checkout.

Generic diffs and their evidence appear in `report.json`. Draft PR publication remains limited to the built-in refund synchronization patch. Recorder-provided fixture state can be used as evidence. Provisioning and cleanup of app-specific accounts, databases, and test data belong to the project's Playwright fixtures.

## Independent validation on Underscore

An independent validation used [Underscore 1.13.7](https://github.com/jashkenas/underscore/tree/d2e7e613a597bec6b16c946e42c91950dcc1a215) with five added Playwright checks. The harness checks actual Underscore modules. The upstream source passed the baseline. A local mutation to `modules/chunk.js` then dropped an incomplete final group.

| Run | Selected | Executed | Observed failures |
| --- | ---: | ---: | ---: |
| Shadow on the mutated commit | 3 / 5 | 5 | 1 |
| Selective on the same commit | 3 / 5 | 3 | 1 |

The smoke check and two chunk checks were selected. Both collection checks were omitted from the selective run. The shadow run caught the one seeded failure with zero misses. The failure was reproduced under the generic fingerprint `arrays:chunk:remainder-preservation`. This validates the adapter route on a separate codebase with an added harness and a seeded mutation.

To reproduce it, start from the Healix QAi root after `npm ci`. These commands make two local commits in the disposable Underscore checkout.

```sh
VALIDATION="$PWD/.qa/underscore-validation"
git clone --depth 1 --branch 1.13.7 https://github.com/jashkenas/underscore.git "$VALIDATION"
mkdir "$VALIDATION/healix-validation"
cp benchmark/external/*.mjs "$VALIDATION/healix-validation/"
printf '/node_modules\n' >> "$VALIDATION/.git/info/exclude"
ln -s "$PWD/node_modules" "$VALIDATION/node_modules"
git -C "$VALIDATION" add healix-validation
git -C "$VALIDATION" commit -m 'Add independent Playwright harness'
BASE_SHA=$(git -C "$VALIDATION" rev-parse HEAD)
```

In that checkout's `modules/chunk.js`, replace `length = array.length;` with `length = array.length - (array.length % count);`. Then run the comparison.

```sh
git -C "$VALIDATION" add modules/chunk.js
git -C "$VALIDATION" commit -m 'Seed chunk remainder regression'
HEAD_SHA=$(git -C "$VALIDATION" rev-parse HEAD)
npm run qa -- analyze --project-root "$VALIDATION" --adapter benchmark/external/underscore.adapter.json \
  --repository jashkenas/underscore --base "$BASE_SHA" --head "$HEAD_SHA" --mode shadow
npm run qa -- analyze --project-root "$VALIDATION" --adapter benchmark/external/underscore.adapter.json \
  --repository jashkenas/underscore --base "$BASE_SHA" --head "$HEAD_SHA" --mode selective
```

Both commands exit with a product failure and print paths to their reports. You can also run the adapter before the mutation using `--path modules/chunk.js` without a Git range to reproduce the passing baseline.
