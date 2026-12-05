# Writing a pull request

Every PR is created with the `/mattpocock-skills:pr` skill: invoke it to write the body before running `gh pr create`, and again before editing a PR body. The body follows the skill's structure (Summary, Evidence, Merge Danger). The notes below say what this repo needs inside those sections: breaking changes go under **Merge Danger**, screenshots under **Evidence**.

Merging to `main` publishes a new image under its commit SHA, and the Owner decides when the pod runs it by deploying that SHA (ADR-0005, ADR-0007), so the body is the last place a reviewer sees what the deploy will do to the running site.

## Breaking changes

A change is **breaking** when something that worked before the merge behaves differently after it, for a User, the Owner, a caller of the API or the running service. Check the whole diff against each kind:

- **Data:** rows or files deleted, rewritten or moved, including by a clean-up the first run triggers.
- **Schema and permissions:** migrations, row-level security, Storage policies or grants that change what an existing session, key or script may do.
- **API:** a route's new status codes, response fields, required inputs or removed paths.
- **Start-up and configuration:** a new or changed environment variable, a new start-up check that can stop the server, a new use of the service key.
- **Deploy order:** code that fails until a migration or a hosted setting is applied. Name the order under **Merge Danger**.
  A pull request that changes `handler.py` names under **Merge Danger** which deploy goes first: looser limits, the Endpoint first; stricter limits, the web app first.
- **Behaviour Users notice:** new limits, removed features, changed wording they rely on, and whether the Owner is affected too.

Each entry says what changes, who is affected, and whether it can be undone.

## Screenshots

When the diff changes anything a person sees, screenshot each step of every UI flow it touches, before and after the change where both exist.

1. Run the app against the local stack and the fake Runpod (`web/README.md`), signed in as a throwaway `example.test` User. A Playwright script under `web/.next-smoke/`, which git ignores, can reuse `web/test/smoke/global-setup.ts` and call `page.screenshot` at each step.
2. Look at every image before using it: it shows the step its caption names, and no real email, password or key.
3. GitHub has no API for PR attachments, so host the images on an orphan branch `pr-assets/<PR number>` holding only the PNGs, pushed after the PR exists. Link each as `https://raw.githubusercontent.com/alstomli/RunPodSLSProj/<commit SHA>/pr-<number>/<file>.png`, pinned to the commit so the link never changes.
4. A native browser dialog (`confirm`, `alert`) never appears in a page screenshot. Caption the step with the dialog's text and say a test checks it.
