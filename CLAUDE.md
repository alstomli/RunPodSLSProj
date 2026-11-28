## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `alstomli/RunPodSLSProj`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical roles, each label named after its role. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Pull requests

Before writing or editing a PR body, read `docs/agents/pull-requests.md` (required sections, breaking changes, screenshots).

### Web app

Before running, testing or writing code in `web/`, read `docs/agents/web-dev.md` (shared Supabase stack, Next 16 docs, browser and Windows gotchas).

### Worker

The Worker (handler, image definition, requirements, tests) lives in `worker/`, and the command-line client that calls the Endpoint in `worker/client/`. Before running or testing either, read `worker/README.md`.

### Database

The Supabase project (local stack configuration and migrations) lives in `database/supabase/`. The Supabase CLI is installed in `web/` and run from there as `npm run supabase -- <command>`. Before starting the stack or applying or pushing migrations, read `database/README.md`.
