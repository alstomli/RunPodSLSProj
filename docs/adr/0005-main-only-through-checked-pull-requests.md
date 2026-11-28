# `main` changes only through checked, up-to-date pull requests, so publishing doesn't re-test

Every push to `main` that touches the web app publishes the web image's `latest` tag to Docker Hub, the image the pod runs, without running the tests. That is safe only because a repository ruleset makes pull requests the sole way into `main` (no bypass, not even for the owner), requires the `check` job to pass, and requires each pull request to be up to date with `main` before it merges, so the code `check` tested is exactly the code that lands. Re-running the tests in the publish job would spend about seven minutes repeating that run.

## Consequences

- Relaxing the ruleset (bypass actors, dropping "up to date", or removing `check` from the required checks) lets untested code reach the published image; add the tests to the publish job first.
- Every pull request gets a `check` result so it can be required: `check` watches the web app (`web/`), the database folder (`database/`, whose migrations the web tests run against), the Worker's handler (`worker/handler.py`, whose limits a web test compares with the form's) and the workflow itself; when none of them changed, `check` is skipped, which GitHub counts as passed. Publishing watches less: only a push that changes `web/` or the workflow publishes, so a change to the database folder or the Worker's handler alone runs `check` but publishes nothing. If the list of changed files can't be read, `check` runs rather than being skipped.
