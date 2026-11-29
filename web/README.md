# Web app

The web frontend for the FLUX.1-dev Endpoint: sign in, make Images, keep a Gallery
(spec: GitHub issue #2). Next.js (App Router) running as a long-running Node server.
Users, Image records and PNG files live in Supabase (see `../docs/adr/0001-*.md`); the Supabase
project's configuration and migrations are in [`../database/`](../database/README.md).

Needs Node 22.15 or newer (the OpenTelemetry packages that push the metrics require it) and Docker (for the local Supabase stack).

## Configuration

Read from environment variables when the server starts; the server refuses to start if one is missing.
Nothing is baked in at build time, and the browser never talks to Supabase or Runpod.

| Variable | What it holds |
|---|---|
| `SUPABASE_URL` | The Supabase project's URL |
| `SUPABASE_ANON_KEY` | The Supabase anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | The Supabase service key (the Job follower uses it, the server once at start to store the limits below, and the Jobs route to record Runpod's refusal of a Job) |
| `RUNPOD_API_KEY` | The Runpod API key |
| `RUNPOD_ENDPOINT_ID` | The Endpoint to send Jobs to |
| `RUNPOD_API_BASE` | Optional. Overrides `https://api.runpod.ai/v2/<endpoint id>` |
| `USER_LIMIT` | Optional, default `20`. The User limit: the most Jobs one User may have counted in any 24 hours |
| `SITE_LIMIT` | Optional, default `200`. The Site limit: the most Jobs all Users together may have counted in any 24 hours |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional. Grafana Cloud's OTLP endpoint, as the stack's OpenTelemetry tile gives it (it ends in `/otlp`; the app adds `/v1/metrics`) |
| `OTEL_EXPORTER_OTLP_HEADERS` | Optional. The headers that hold the Grafana Cloud credentials, as the same tile gives them (`Authorization=Basic%20<token>`). A secret |
| `METRICS_PUSH_INTERVAL_MS` | Optional, default `60000`. How often the metrics are pushed, in milliseconds |

Metrics are on when both `OTEL_EXPORTER_OTLP_*` variables are set and off when neither is: the server then sends
nothing and behaves as it did before metrics existed. With exactly one set, the server refuses to start and names
the missing one, as it does for an endpoint that isn't an http or https URL and for a push interval that isn't a
positive whole number. See [Metrics](#metrics).

A limit that isn't a positive whole number stops the server from starting. A Job counts from the moment it is
stored, whether it is later cancelled, fails or completes, and even after its Image is deleted; it stops counting
only if Runpod refuses it. A Job past a limit gets HTTP 429 with `{ error, limit, retryAt }` and never reaches Runpod.
The server stores the limits in the database when it starts, and the database never allows more than those.
`limit` is `"user"` or `"site"`; at the Site limit the message says the site has reached its limit for now.
Against the local stack, the tests and `npm run dev:local` start with a Site limit of 1,000,000, because test
runs leave hundreds of Jobs counted for 24 hours on the shared stack.

On the pod, `RUNPOD_API_KEY` comes from a Runpod Secret (see [Deploying](#deploying-steps-only-the-owner-can-do)).
The container listens on port 3000 (`PORT` and `HOSTNAME` are set in the image; leave them alone).

## Working on it

```sh
npm install
npm run supabase -- start  # local Supabase in Docker, built from ../database/supabase/migrations
npm run dev:local       # app on http://127.0.0.1:3000 against the local stack; Runpod is never called
npm test                # Vitest: real HTTP routes, local Supabase, fake Runpod
npm run check           # typecheck, lint and npm test: what CI runs on every pull request
npm run test:container  # builds the Docker image and tests a container against the local stack
npm run test:smoke      # Playwright: one browser test from sign-in to download (see below)
```

`npm run supabase -- <command>` runs the Supabase CLI installed here against the project in
`../database/` (a bare `npx supabase <command>` in this folder doesn't find it). Applying a new
migration and the other database commands are in [`../database/README.md`](../database/README.md).

`npm run dev:local` takes these options after `--`:

- `--fake-runpod`: a demo Runpod that plays every Job through to a generated PNG (queued for 3 s,
  running until 8 s). A prompt containing `fail` ends failed, `error` ends with a Worker error, and
  `cold` waits 30 s in the queue first, like a Cold start. Without it, Runpod points at a port where
  nothing listens.
- `--port <port>`: another port than 3000.
- `--prod`: the production build (run `npm run build` first).

Anyone can create an account at `/sign-up` with an email and a password (at least 6 characters)
and is signed straight in, with no email confirmation. The local stack has sign-up switched on
(`enable_signup` in `../database/supabase/config.jsonc`). Users can also be created in Supabase (locally:
Studio at http://127.0.0.1:54323, or the admin API).

### Browser smoke test

`npm run test:smoke` runs one Playwright test in Chromium: sign in, type a prompt, press Generate,
watch the status change and the Image appear, click Download, and check the file's name
(`<prompt-slug>_seed<seed>.png`) and that it is a PNG. It starts its own dev server against the
local Supabase stack (started if it isn't running) and a fake Runpod (`scripts/demo-runpod.mjs`),
with the Job follower's timer on; the real Endpoint is never called. It takes about 25 s.
Its server log and results go to `.next-smoke/`.

The first time, install the browser: `npx playwright install chromium`.

## Deviations from the spec (on purpose)

These differ from, or go beyond, spec #2. They were reviewed and kept; please don't "fix" them.

- **Sign-in has more answers than 401.** Wrong details give 401 as specified. A missing email or
  password gives 400, Supabase Auth's rate limit gives 429, and Supabase Auth being unavailable
  gives 503, each with a sentence for the User.
- **`/run` is not retried on 5xx.** The spec says Runpod's 429 and 5xx replies are retried. That
  holds for `/status` and `/cancel`. For `/run`, only 429 is retried, because a 5xx may have
  queued the Job already, and a retry could queue it twice.
- **Test seams in the app.** `GET /api/me` exists for the container test (proves the server acts
  as the User). `processPendingJobs({ userId, now })` lets tests step (and clean up) only their own Jobs
  and move the clock; a clean-up test must always pass `userId`, since the stack is shared. `JOB_FOLLOWER=off` turns the follower's timer off.
  `METRICS_PUSH_INTERVAL_MS` shortens the wait between pushes of the metrics, so a test sees a count a moment after it changes;
  a deployment leaves it unset.
- **Uploads come before the saved-once update.** The follower uploads the PNG (`upsert: true`)
  and then marks the row completed only if it is still unfinished. Two copies racing may both
  upload, but to the same path, so there is still one file per Image and one completed row.

Beyond the spec: a Job's row is stored before it is submitted, and the User's own session records
the Runpod Job id (row-level security allows exactly that, once). Runpod's refusal is recorded with the
service key, since a refused Job stops counting against the limits. A Job that still has no Runpod
id after 2 minutes is marked failed ("never reached Runpod"). `GET /api/jobs/current` gives the
page the newest unfinished Job after a reload. Next's image optimizer is off
(`images.unoptimized`), so `/_next/image` can never serve a User's file.

## Layout

- `app/` pages and server routes (`app/api/...`)
- `proxy.ts` turns away visitors who aren't signed in (401 for `/api/*`, redirect to `/sign-in` for pages)
- `lib/session.ts` the visitor's Supabase session; the server acts as that User
- `lib/config.ts` configuration from the environment
- `lib/metrics.ts` every metric's name, kind and allowed label values, and the functions the rest of the app records with
- `test/` Vitest tests, the fake Runpod, the fake Grafana Cloud and test helpers; `test/container/` tests the Docker image; `test/smoke/` is the Playwright browser smoke test
- `Dockerfile`, `.dockerignore` the container image (published by `../.github/workflows/web.yml`)

The Supabase project (local stack config and migrations) is not in this folder: it is in
`../database/`, and the `supabase` script in `package.json` points the CLI there.

## Metrics

The app counts what happens to Jobs and pushes the counts to Grafana Cloud over OTLP/HTTP
(`../docs/adr/0006-*.md`). Nothing else runs on the pod, and there is no metrics route.

| Metric (OTLP name) | In Grafana | Labels |
|---|---|---|
| `jobs.finished` | `jobs_finished_total` | `user_id`; `outcome`: `completed`, `failed`, `cancelled`; `reason` (failed only) |
| `jobs.refused` | `jobs_refused_total` | `user_id`; `limit`: `user`, `site` |
| `job.wait` (histogram, seconds) | `job_wait_seconds_bucket`, `_sum`, `_count` | none |
| `job.run` (histogram, seconds) | `job_run_seconds_bucket`, `_sum`, `_count` | none |
| `site.jobs.counted` | `site_jobs_counted` | none |
| `site.limit` | `site_limit` | none |
| `runpod.calls.failed` | `runpod_calls_failed_total` | `call`: `run`, `status`, `cancel`; `status`: the HTTP status Runpod sent (`503`), or `unreachable` |
| `follower.runs.failed` | `follower_runs_failed_total` | none |

- `site.jobs.counted` and `site.limit` are gauges: the Jobs counted against the Site limit in the last 24 hours, and the
  configured Site limit. Every copy of the app reads both when a push is collected, so dashboard queries take the
  maximum across instances. The count is read from the database with the service key (Jobs Runpod refused left out,
  as when the limit is enforced). If the read fails, or takes longer than the push interval (30 seconds at most),
  that push goes out without `site.jobs.counted`; a failed read is logged like a failed push.
- A Job is counted once, when the Job follower marks it finished, by the copy of the app whose update changed the row.
  A Job that Runpod refuses at submit is not a finished Job.
- A Job turned away by the User limit or the Site limit is counted as refused where the Jobs route answers 429,
  and is not a finished Job.
- Wait and run time are recorded when a Job is counted as finished, whatever its outcome, from `delayTime` and
  `executionTime` in Runpod's last `/status` reply, in buckets from 1 second to 10 minutes. A figure the reply
  lacks, or one that isn't a number of zero or more, records nothing. Neither carries a User id.
- What Runpod's documentation settles about those two fields, read 2026-11-28 without calling the real Endpoint:
  the names, which appear in the example `COMPLETED` replies of `/status` and `/runsync`
  (<https://docs.runpod.io/serverless/endpoints/operation-reference>). It states no unit: milliseconds is inferred
  from the examples (`"delayTime": 31618, "executionTime": 1437`) and held in one constant in `lib/runpod.ts`. It
  doesn't define what they time: that `delayTime` is the Wait is inferred from the console's "Delay time", the
  time from entering the queue until a Worker picks the request up, a Cold start included
  (<https://docs.runpod.io/serverless/endpoints/job-states>). It shows no failed, cancelled or timed-out reply, so
  whether those carry the fields is unknown. The Owner's check against the real site should compare one real
  reply with these three assumptions.
- A call to Runpod is counted in `runpod.calls.failed` once, when it ends in an error after its retries; a call that
  succeeds on a retry counts nothing. The `status` label is the number Runpod answered with, never text from the
  error: `unreachable` means no answer came (connection refused or dropped, or no reply within 60 seconds), and
  `other` stands for a number outside 100 to 599. A 2xx reply that isn't JSON is counted under its 2xx status.
- Two things are deliberately not failed calls. A 404 on `status` is Runpod's normal answer for a Job whose result
  expired: the Job follower marks that Job failed, so it shows in `jobs.finished`. A 2xx reply the app can't use
  (no Job id from `run`, an unknown Job status) is only logged.
- A Job that Runpod refuses at submit adds one to `runpod.calls.failed` with `call="run"` and nothing to
  `jobs.finished`. Submit and cancel failures are counted by the server; `status` failures by the Job follower.
- `follower.runs.failed` gains one for each Job follower run that threw (for example the list of unfinished Jobs
  couldn't be read) or that left at least one Job unfollowed, however many Jobs that was. A run whose clean-up
  steps (Jobs that never reached Runpod, expired Images, old Job counts) failed is logged and not counted.
- A User appears by id only. No metric carries an email, a prompt, a Job id or an Image id.
- Each running copy of the app sends its own random instance id (`service.instance.id`, the `instance` label in
  Grafana) under the service name `runpodslsproj-web` (the `job` label). Counts restart from zero with the server,
  so dashboard queries use `increase` or `rate` and add across instances.
- The app pushes once per interval and once more when it is stopped cleanly (SIGTERM or SIGINT), waiting at most
  5 seconds for that last push. A crash or a killed pod loses up to one interval.
- A failed push never fails a request or a Job follower run. It is logged as `Metrics: ...`, at most once every 10 minutes.
- Only `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` switch metrics on. The tile's
  `OTEL_EXPORTER_OTLP_PROTOCOL` has no effect: the app always sends JSON over HTTP.
- `npm run dev:local` and the smoke test remove the two variables from what they pass on, so a developer's shell
  can't make a local run push to a real stack. The tests push to a fake Grafana Cloud (`test/fake-grafana.ts`).

A failed Job carries one `reason`, chosen by the Job follower from this list and never taken from the error's text:

| `reason` | The Job follower saw |
|---|---|
| `worker_error` | Runpod reports `COMPLETED` with an error from the Worker, or with no image |
| `failed_on_runpod` | Runpod reports `FAILED` |
| `timed_out` | Runpod reports `TIMED_OUT` |
| `result_expired` | Runpod answers 404 for the Job |
| `never_reached_runpod` | a Job still unsent 2 minutes after it was created |

The image sets `NEXT_MANUAL_SIG_HANDLE=true`, which hands SIGTERM and SIGINT to the app: it makes the last push
and exits, with the same exit codes as Next (143 and 130). Next's own handler would exit before the push arrived.
The cost is that requests still in flight at that moment are cut off, where Next would have let them finish; a Job
cut off before it reached Runpod is marked failed by the Job follower after 2 minutes, as after any other stop.

## Container image

`Dockerfile` (in this folder) builds the production server: a multi-stage build of
`next build`'s standalone output, run as `node server.js` on port 3000. The image holds no
secrets and no project-specific values, so one image works for any deployment.

```sh
docker build -t runpodslsproj-web .
docker run --rm -p 3000:3000 \
  -e SUPABASE_URL -e SUPABASE_ANON_KEY -e SUPABASE_SERVICE_ROLE_KEY \
  -e RUNPOD_API_KEY -e RUNPOD_ENDPOINT_ID \
  runpodslsproj-web
```

(`-e NAME` passes the value from your shell.) Against the local Supabase stack, use
`http://host.docker.internal:54321` as `SUPABASE_URL`, since `127.0.0.1` inside the container
is the container itself. Starting the server also starts the Job follower; there is nothing else to run.

The GitHub Actions workflow `../.github/workflows/web.yml` has two main jobs:

- `check`, on every pull request: `npm run check` against a local Supabase stack started in the job.
  A pull request that changes nothing under `web/`, nor under `../database/` (whose migrations the
  tests run against), nor the Worker's handler (`../worker/handler.py`,
  whose limits `test/worker-limits.test.ts` compares with the form's), nor the workflow skips it,
  and GitHub counts the skip as passed.
- `publish`, on every push to `main` that changes `web/` or the workflow: builds this image and
  publishes it to Docker Hub as `<docker hub user>/runpodslsproj-web`, tagged `latest` and with the commit SHA.
  The user comes from the repository variable `DOCKERHUB_USERNAME` (see [Deploying](#deploying-steps-only-the-owner-can-do)).

`publish` doesn't re-run the tests: `main` takes changes only through pull requests that passed
`check` and were up to date with `main` (a repository ruleset the owner sets up).

## Images are deleted after 7 days

Every finished Image (completed, failed or cancelled) is deleted 7 days after it was made, so
storage stays within the Supabase free plan. The Job follower does it on its timer, with the
service key: for each Image it deletes the PNG in Storage first and then the row, so a crash
leaves at most a row without a file, which the next run removes, never a file without a row.
Unfinished Jobs are never deleted. The 7 days are a constant (`IMAGE_RETENTION_MS` in
`lib/retention.ts`), not a setting. The main page says "Images are deleted after 7 days." above
the Gallery. The same runs also prune the records of counted Jobs that have left the limits'
24-hour window, measured on the database's clock; a record still inside the window is never pruned.

A User can also delete one of their own finished Images sooner, with its Delete button in the
Gallery (`DELETE /api/images/<id>`, which acts as the signed-in User). Row-level security and a
Storage policy let a User delete only their own finished rows and their own files; an unfinished
Job has no Delete button (Cancel is for those). If Storage removes nothing, the row stays and the
request fails, so no file is left without a row. A deleted Image still counts against the User
and Site limits for its 24 hours.

## Deploying (steps only the owner can do)

> **Before deploying this version: download any Images you want to keep.** The first clean-up
> after deployment deletes every existing Image older than 7 days, the Owner's included, and
> they can't be brought back.

The app runs on a Runpod CPU pod that keeps no data; everything lives in Supabase. Never put a
real email address, password or key in this repository.

1. **Create the Supabase project** at [supabase.com](https://supabase.com) (the free plan is
   enough; it pauses after about a week without activity and stores about 1 GB of files).
   Note the project URL, the anon key and the service role key (dashboard: *Project Settings →
   API Keys*; the service role key is a secret, keep it out of the repository).
   Under *Authentication → Sign In / Providers*, keep *Allow new users to sign up* switched on,
   and under *Email* switch off *Confirm email*, so a new User is signed straight in. Keep the
   minimum password length at 6.
2. **Apply the migrations** (schema, row-level security, Storage bucket and policies): follow
   [Pushing migrations to the hosted project](../database/README.md#pushing-migrations-to-the-hosted-project-owner)
   in the database folder's README, and again whenever new files appear in
   `../database/supabase/migrations/`.
3. **Create your own User**: sign up at `/sign-up` once the app is running (step 6), or in the
   Supabase dashboard: *Authentication → Users → Add user → Create new user*, with your email and
   a password, and *Auto Confirm User* ticked.
4. **Make sure the Runpod Secret holding the API key exists**: Runpod console → *Secrets*.
   Note its name; the pod reads it as `{{ RUNPOD_SECRET_<name> }}`. The key needs access to the Endpoint.
5. **Let the workflow publish to Docker Hub.**
   - On Docker Hub: *Account settings → Personal access tokens → Generate new token*, with
     *Read & Write* access.
   - On GitHub: the repository's *Settings → Secrets and variables → Actions*. Add the variable
     `DOCKERHUB_USERNAME` (your Docker Hub user) and the secret `DOCKERHUB_TOKEN` (the token).

   The first push creates the repository `<docker hub user>/runpodslsproj-web`. It is public unless
   your Docker Hub account makes new repositories private; keep it public, since Runpod pulls the
   image without credentials.
6. **Create the CPU pod**: Runpod console → *Pods* → *Deploy* → *CPU*, with
   - container image `docker.io/<docker hub user>/runpodslsproj-web:latest`
     (or a commit SHA tag to pin a version),
   - *Expose HTTP ports*: `3000`, no volume (the pod keeps nothing),
   - environment variables:

     | Variable | Value |
     |---|---|
     | `SUPABASE_URL` | the project URL from step 1 |
     | `SUPABASE_ANON_KEY` | the anon key from step 1 |
     | `SUPABASE_SERVICE_ROLE_KEY` | the service role key from step 1 |
     | `RUNPOD_ENDPOINT_ID` | the FLUX.1-dev Endpoint's id |
     | `RUNPOD_API_KEY` | `{{ RUNPOD_SECRET_<name> }}`, the Secret from step 4 |

   The app is then at `https://<pod id>-3000.proxy.runpod.net`. Sign in with the User from step 3.
   If the pod's logs say `Missing environment variable(s): ...`, add that variable and restart.

Start and stop the pod by hand. A new image is published on every push to `main`; to run it,
restart or redeploy the pod so it pulls `latest` again, or set the image to the new SHA tag.

## Dealing with a bad User (Owner)

There is no admin page; use the Supabase dashboard, *Authentication → Users*, and find the User
by email.

- **Ban**: open the User's menu (*…*) and choose *Ban user*, with a duration. A banned User can't
  sign in or refresh a session until the ban ends; their Images stay. Choose *Unban user* to undo it.
- **Delete**: choose *Delete user*. This removes the account for good, and with it their Image rows.
  Their PNG files stay in Storage: first copy the User's id from the dashboard and delete the folder
  with that name under *Storage → images*. A deleted User can sign up again with the same email,
  so ban instead when you want them kept out.
