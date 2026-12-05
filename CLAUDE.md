## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `alstomli/RunPodSLSProj`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical roles, each label named after its role. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Pull requests

Create every PR with the `/mattpocock-skills:pr` skill: invoke it to write the body before running `gh pr create`, and again before editing a PR body. Also read `docs/agents/pull-requests.md` (breaking changes, screenshots).

### Web app

Before running, testing or writing code in `web/`, read `docs/agents/web-dev.md` (shared Supabase stack, Next 16 docs, browser and Windows gotchas).

### Worker

The Image Endpoint's Worker (handler, requirements, pins, tests) lives in `worker/`, and the Video Endpoint's, a separate flash App, in `video-worker/`. Before running or testing either, read its folder's `README.md`.

### Database

The Supabase project (local stack configuration and migrations) lives in `database/supabase/`. The Supabase CLI is installed in `web/` and run from there as `npm run supabase -- <command>`. Before starting the stack or applying or pushing migrations, read `database/README.md`.
