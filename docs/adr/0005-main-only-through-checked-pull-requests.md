# `main` changes only through checked, up-to-date pull requests, so publishing doesn't re-test

Every push to `main` that touches the web app publishes the web image to Docker Hub, the image the pod can then be deployed to run, without running the tests. That is safe only because a repository ruleset makes pull requests the sole way into `main` (no bypass, not even for the owner), requires the `check` job to pass, and requires each pull request to be up to date with `main` before it merges, so the code `check` tested is exactly the code that lands. Re-running the tests in the publish job would spend about seven minutes repeating that run.

## Consequences

- Relaxing the ruleset (bypass actors, dropping "up to date", or removing `check` from the required checks) lets untested code reach the published image; add the tests to the publish job first.
- Every pull request gets a `check` result so it can be required: `check` runs when anything the web tests read changed (the web app, the database folder, the Worker's handler, the workflow) and is otherwise skipped, which GitHub counts as passed. Publishing watches only the web app and the workflow. If the list of changed files can't be read, `check` runs rather than being skipped.
- Later change: the image is tagged with its commit SHA only, never `latest`, and the pod changes image only when the Owner deploys a SHA ([ADR-0007](0007-deploy-web-by-pinned-commit-sha-never-latest.md)). The rule about what reaches `main` is unchanged.
