# Web app

The web frontend for the FLUX.1-dev Endpoint: sign in, make Images, keep a Gallery
(spec: GitHub issue #2). Next.js (App Router) running as a long-running Node server.
Users, Image records and PNG files live in Supabase (see `../docs/adr/0001-*.md`); the Supabase
project's configuration and migrations are in [`../database/`](../database/README.md).

Needs Node 22.15 or newer (the OpenTelemetry packages that push the metrics require it) and Docker (for the local Supabase stack).

## Configuration

Read from environment variables when the server starts; the server refuses to start if a required one is missing.
Nothing is baked in at build time, and the browser never talks to Supabase or Runpod.

| Variable | What it holds |
|---|---|
| `SUPABASE_URL` | The Supabase project's URL |
| `SUPABASE_ANON_KEY` | The Supabase anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | The Supabase service key (the Job follower uses it, the server once at start to store the limits below, the Jobs route to record Runpod's refusal of a Job, and the metrics to count the Jobs that count against the Site limit) |
| `RUNPOD_API_KEY` | Required unless `USE_V2_ENDPOINT` is `true`. The Runpod API key for the Endpoint below |
| `RUNPOD_ENDPOINT_ID` | Required unless `USE_V2_ENDPOINT` is `true`. The Endpoint to send Jobs to |
| `RUNPOD_API_BASE` | Optional. Overrides `https://api.runpod.ai/v2/<endpoint id>` |
| `USE_V2_ENDPOINT` | Optional, default `false`. `true` sends every Runpod call to the v2 Endpoint below instead of the one above |
| `RUNPOD_API_KEY_V2` | Required when `USE_V2_ENDPOINT` is `true`. The Runpod API key for the v2 Endpoint |
| `RUNPOD_ENDPOINT_ID_V2` | Required when `USE_V2_ENDPOINT` is `true`. The v2 Endpoint, the one `worker/` deploys (see `worker/README.md`) |
| `RUNPOD_API_BASE_V2` | Optional. Overrides `https://api.runpod.ai/v2/<v2 endpoint id>` |
| `RUNPOD_VIDEO_ENDPOINT_ID` | Optional. The Video Endpoint. Unset, the app has no Video Endpoint |
| `RUNPOD_VIDEO_API_KEY` | Required when `RUNPOD_VIDEO_ENDPOINT_ID` is set. The Runpod API key for the Video Endpoint |
| `RUNPOD_VIDEO_API_BASE` | Optional. Overrides `https://api.runpod.ai/v2/<video endpoint id>` |
| `USER_LIMIT` | Optional, default `20`. The User limit: the most Jobs one User may have counted in any 24 hours |
| `SITE_LIMIT` | Optional, default `200`. The Site limit: the most Jobs all Users together may have counted in any 24 hours |
| `USER_VIDEO_LIMIT` | Optional, default `3`. The User Video limit: the most Videos one User may have counted in any 24 hours, apart from the User limit |
| `SITE_VIDEO_LIMIT` | Optional, default `30`. The Site Video limit: the most Videos all Users together may have counted in any 24 hours, apart from the Site limit |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional. Grafana Cloud's OTLP endpoint, as the stack's OpenTelemetry tile gives it (it ends in `/otlp`; the app adds `/v1/metrics`) |
| `OTEL_EXPORTER_OTLP_HEADERS` | Optional. The headers that hold the Grafana Cloud credentials, as the same tile gives them (`Authorization=Basic%20<token>`). A secret |
| `METRICS_PUSH_INTERVAL_MS` | Optional, default `60000`. How often the metrics are pushed, in milliseconds |

`USE_V2_ENDPOINT` picks the Image Endpoint, with its own API key, for submitting, following and cancelling every Image Job; any
value other than `true` or `false` (lower case) stops the server from starting. The app doesn't record which Endpoint
a Job went to, so after a change the Job follower asks the newly chosen Endpoint about Jobs sent to the other one, and
those Jobs may fail as expired. Change it, and restart, only when no Job is running.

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
  `cold` waits 30 s in the queue first, like a Cold start. It also switches Videos on with a second
  demo Runpod as the Video Endpoint, which plays the Video Worker: it uploads
  `scripts/demo-video.mp4` (a one-second 128x72 H.264 MP4 at 24 fps) to each Video's signed upload
  URL once and reports it. `scripts/demo-runpod.mjs` reads that file relative to the working
  directory, so run it from `web/`, as `npm run dev:local` and the smoke test do (Playwright loads
  the script without `import.meta`). Without it, Runpod points at a port where nothing listens and Videos are off.
- `--port <port>`: another port than 3000.
- `--prod`: the production build (run `npm run build` first).

Anyone can create an account at `/sign-up` with an email and a password (at least 6 characters)
and is signed straight in, with no email confirmation. The local stack has sign-up switched on
(`enable_signup` in `../database/supabase/config.jsonc`). Users can also be created in Supabase (locally:
Studio at http://127.0.0.1:54323, or the admin API).

### Browser smoke test

`npm run test:smoke` runs one Playwright test in Chromium: sign in, type a prompt, press Generate,
watch the status change and the Image appear, click Download, and check the file's name
(`<prompt-slug>_seed<seed>.png`) and that it is a PNG. Another test makes a Video from a finished
Image, reloads while it runs, and checks the inline player and the downloaded `.mp4`. It starts its own dev server against the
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
id after 2 minutes is marked failed ("never reached Runpod"). Each Job follower run follows every
unfinished Job, newest first, so the Jobs Users are waiting on go before old ones. It reads them in pages
(the database answers at most 1,000 rows a request), each page starting after the last row read rather
than at an offset, so a Job another copy finishes meanwhile can't push one out of the list. `GET /api/jobs/current` gives the
page the newest unfinished Job after a reload. Next's image optimizer is off
(`images.unoptimized`), so `/_next/image` can never serve a User's file.

## Layout

- `app/` pages and server routes (`app/api/...`)
- `proxy.ts` turns away visitors who aren't signed in (401 for `/api/*`, redirect to `/sign-in` for pages)
- `lib/session.ts` the visitor's Supabase session; the server acts as that User
- `lib/config.ts` configuration from the environment
- `lib/metrics.ts` every metric's name, kind and allowed label values, and the functions the rest of the app records with
- `test/` Vitest tests, the fake Runpod, the fake Grafana Cloud and test helpers; `test/container/` tests the Docker image; `test/smoke/` is the Playwright browser smoke test
- `../grafana/owner-dashboard.json` (outside `web/`) the Owner's Grafana dashboard (see [Monitoring](#monitoring))
- `Dockerfile`, `.dockerignore` the container image (published by `../.github/workflows/web.yml`)

The Supabase project (local stack config and migrations) is not in this folder: it is in
`../database/`, and the `supabase` script in `package.json` points the CLI there.

## Metrics

The app counts what happens to Jobs and pushes the counts to Grafana Cloud over OTLP/HTTP
(`../docs/adr/0006-*.md`). Nothing else runs on the pod, there is no metrics route, and there is no local
Prometheus or Grafana for development.

| Metric (OTLP name) | In Grafana | Labels |
|---|---|---|
| `jobs.finished` | `jobs_finished_total` | `user_id`; `endpoint`; `outcome`: `completed`, `failed`, `cancelled`; `reason` (failed only) |
| `jobs.refused` | `jobs_refused_total` | `user_id`; `endpoint`; `limit`: `user`, `site` |
| `job.wait` (histogram, seconds) | `job_wait_seconds_bucket`, `_sum`, `_count` | `endpoint` |
| `job.run` (histogram, seconds) | `job_run_seconds_bucket`, `_sum`, `_count` | `endpoint` |
| `site.jobs.counted` | `site_jobs_counted` | none |
| `site.limit` | `site_limit` | none |
| `site.videos.counted` | `site_videos_counted` | none |
| `site.video.limit` | `site_video_limit` | none |
| `runpod.calls.failed` | `runpod_calls_failed_total` | `endpoint`; `call`: `run`, `status`, `cancel`; `status`: the HTTP status Runpod sent (`503`), or `unreachable` |
| `follower.runs.failed` | `follower_runs_failed_total` | none |

- `endpoint` names the Endpoint a Job or call went to: `image` for the Image Endpoint, `video` for the Video Endpoint.
  Every Image Job carries `image`, whichever of the v1 and v2 Endpoints `USE_V2_ENDPOINT` picks.

- `site.jobs.counted` and `site.limit` are gauges: the Jobs counted against the Site limit in the last 24 hours, and the
  configured Site limit. Every copy of the app reads both when a push is collected, so dashboard queries take the
  maximum across instances. The count is read from the database with the service key (Jobs Runpod refused left out,
  as when the limit is enforced). If the read fails, or takes longer than 5 seconds (or than the push interval, if
  that is shorter), that push goes out without `site.jobs.counted`; a failed read is logged like a failed push.
- `site.videos.counted` and `site.video.limit` are the same two gauges for the Video Endpoint: the Video Jobs counted
  against the Site Video limit in the last 24 hours (`counted_videos`, refused ones left out) and the configured
  `SITE_VIDEO_LIMIT`. Like every metric but the two counts by User, they name no User.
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
  Grafana) under the service name `runpodslsproj-web` (the `job` label). Each copy's counts start from zero with
  the server and never reset, so a dashboard query counts a period as the value at its end minus the value at its
  start, and adds across instances (see [Monitoring](#monitoring)).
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

## Monitoring

The Owner's dashboard is `../grafana/owner-dashboard.json`: import it into Grafana Cloud (steps 7 to 10 under
[Deploying](#deploying-steps-only-the-owner-can-do)). It has six panels, top to bottom, and a **Data source**
variable at the top that you point at the stack's Prometheus data source, so the file imports into any stack.

| Panel | Shows |
|---|---|
| Jobs counted against the Site limit, last 24 hours | three numbers: the Jobs counted in the last 24 hours, the Site limit, and the first as a share of the second (orange from 80%, red at 100%) |
| Jobs finished over time, by outcome | stacked bars: completed, failed, cancelled |
| Failed Jobs, by reason | stacked bars, one colour per `reason` |
| Wait and run time, median and 95th percentile | four lines, for the whole site |
| Users by id, Jobs in the chosen period | a table of completed, failed, cancelled and refused Jobs per User id, busiest first; the period is the time range at the top right |
| Failed calls to Runpod, and failed Job follower runs | stacked bars, the calls split by call and by the HTTP status Runpod answered with |

What is measured is listed under [Metrics](#metrics). The Site limit panel takes the maximum across copies of each value.

How the panels count. Every copy of the app sends its own random instance id, so each of its series starts from zero
and never resets; a restart starts new series and the old ones stop. A panel counts a period as each series' last value
in the period minus its last value before the period, or minus zero for a series born in the period, and adds the series
up. A User's first Job of each kind counts as 1 that way, although Grafana Cloud adds no zero at a series' start, where
`increase()` and `rate()` would miss it.

- *Users by id* counts over the time range at the top right (`$__range`).
- Each bar counts over exactly its own step (`$__interval`: 1 minute, the push interval and the panels' Min step, or
  longer when Grafana widens it for a long time range). One Job is one bar of height 1, never split across bars, and the
  bars of *Jobs finished over time* add up to the table's Completed, Failed and Cancelled columns for the same period. Grafana
  lines the bars up on whole steps, so the first and last bar can reach up to one step past the period's edges.
- A Job lands in the bar of the first push that carries it. Pushes drift against the steps, so now and then a step
  holds no push and its Job shows one bar later, beside the next one. After a gap in the pushes, all the Jobs of the
  gap show in the first bar after it.
- *Wait and run time* takes the same difference per histogram bucket (`le`), over the hour up to each point, and
  reads the median and 95th percentile from those buckets. The hour is deliberate: a point covering only its own minute
  would hold one Job at most times, too thin a sample for a 95th percentile, while an hour holds enough Jobs to mean
  something and still shows a change within the hour. So one Job holds the lines level for an hour after it finishes,
  and a point is empty when no Job finished in the hour before it. The figures are exact only to a bucket's width: a
  single Job with a Wait of 25.2 seconds, in the bucket from 20 to 30, shows a median of 25 and a 95th percentile of 29.5.
- The value before a period is looked for up to 1 hour back. A copy whose pushes stop for more than an hour and then
  resume (Grafana Cloud unreachable all that time) has its whole count counted again in the first bar after the gap, and
  in the table when none of its pushes falls in the hour before the period's start. A shorter gap, or a restart, counts nothing twice.
**With two copies running different Site limits, the dashboard shows the higher one, but the lower one is what holds
Jobs back:** each Job is held to the lower of its own copy's limit and the limit of the copy that started last, so
Jobs can be refused while the panel still shows room. `test/dashboard.test.ts` derives each Prometheus name from `lib/metrics.ts` and fails when the
dashboard queries a name or label the app doesn't emit, or leaves a metric out, so a new or renamed metric needs the
dashboard changed with it.

- **To see who a User id is**, look it up in the Supabase dashboard (*Authentication → Users*); the dashboard shows
  Users by id only (see [Metrics](#metrics)).
- **A deleted or banned User's id stays for up to 14 days.** Grafana Cloud keeps metrics for 14 days on the free plan and
  can't remove one User's history, so the id (with that User's counts) stays in the table and the charts until
  the 14 days pass.
- **Wait** is the time from Runpod accepting a Job until a Worker starts it, a Cold start included; the panel is called
  Wait for that reason. Wait and run time come from Runpod's status replies (see [Metrics](#metrics)) and are for the whole
  site, not per User.

The Grafana Cloud free plan, as its pricing page read on 2026-11-28:

- 10,000 active series. A series stays active for 20 minutes after its last data point. Each copy of the app
  keeps pushing every series it has made since it started, so a series stays active until that copy stops. A User
  costs one series per kind of Job they have had: 1 if all their Jobs completed, typically 2 to 4 (completed, now and
  then cancelled, failed for one reason or refused by one limit), and at most 9 (completed, cancelled, failed with each
  of the 5 reasons, refused by each of the 2 limits). The rest of the site costs about 40 series. So the plan holds
  roughly 2,500 to 5,000 Users who made a Job since the copy started in the typical case, and about 1,100 at worst;
  two copies running at once, or a restart within the last 20 minutes, count each User's series twice
  (see `../docs/adr/0006-*.md`). **What happens above 10,000 series is not documented**; keep an
  eye on the usage figures in Grafana Cloud as Users sign up.
- 14 days of retention.
- 3 Grafana users.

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
  publishes it to Docker Hub as `<docker hub user>/runpodslsproj-web`, tagged with the full commit SHA only. There is no `latest` tag, so a tag always means one fixed version
  (ADR-0007).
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
   - container image `docker.io/<docker hub user>/runpodslsproj-web:<full commit SHA>`, the SHA of a published
     image (the tag of a successful *Web* run's `publish` job, or any tag in the Docker Hub repository),
   - *Expose HTTP ports*: `3000`, no volume (the pod keeps nothing),
   - environment variables:

     | Variable | Value |
     |---|---|
     | `SUPABASE_URL` | the project URL from step 1 |
     | `SUPABASE_ANON_KEY` | the anon key from step 1 |
     | `SUPABASE_SERVICE_ROLE_KEY` | the service role key from step 1 |
     | `RUNPOD_ENDPOINT_ID` | the FLUX.1-dev Endpoint's id |
     | `RUNPOD_API_KEY` | `{{ RUNPOD_SECRET_<name> }}`, the Secret from step 4 |

     To send Jobs to the v2 Endpoint instead, also set `USE_V2_ENDPOINT`, `RUNPOD_ENDPOINT_ID_V2` and
     `RUNPOD_API_KEY_V2` (see [Configuration](#configuration)), with the key as a Secret like `RUNPOD_API_KEY`.

   The app is then at `https://<pod id>-3000.proxy.runpod.net`. Sign in with the User from step 3.
   If the pod's logs say `Missing environment variable(s): ...`, add that variable and restart.

Monitoring is optional and stays off until steps 7 to 9 are done; the app works without it. Do them after step 6, then
follow GitHub issue #51 to check them against the real site.

7. **Create a Grafana Cloud stack** at [grafana.com](https://grafana.com) (the free plan is enough: see
   [Monitoring](#monitoring) for its limits). Note which region you pick.
8. **Generate the token and the headers.** In the stack, open the *OpenTelemetry* tile and click *Configure*.
   Follow its instructions to generate an authentication token; it then shows the values for
   `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`. The token is a secret:
   keep it out of the repository and out of chat.
   - **Headers value in a Runpod Secret**: Runpod console → *Secrets* → create a Secret, say `grafana_otlp_headers`,
     holding the value of `OTEL_EXPORTER_OTLP_HEADERS` exactly as the tile gives it (it looks like
     `Authorization=Basic%20<token>`). The pod reads it as `{{ RUNPOD_SECRET_grafana_otlp_headers }}`.
   - The endpoint is not secret: it looks like `https://otlp-gateway-<region>.grafana.net/otlp` (it ends in `/otlp`; the app adds `/v1/metrics`).
   - The protocol variable is not needed (see [Metrics](#metrics)).
9. **Set the two variables on the pod** (edit the pod from step 6 and restart it; both or neither, or the server refuses to start):

   | Variable | Value |
   |---|---|
   | `OTEL_EXPORTER_OTLP_ENDPOINT` | the endpoint from the tile |
   | `OTEL_EXPORTER_OTLP_HEADERS` | `{{ RUNPOD_SECRET_grafana_otlp_headers }}` (the Secret from step 8) |

   The first push goes out one interval (60 seconds) after the server starts. If the pod's logs say
   `Metrics: a push to Grafana Cloud failed`, check the endpoint and the token.
10. **Import the dashboard**: in Grafana, *Dashboards → New → Import → Upload dashboard JSON file*, choose
    `grafana/owner-dashboard.json` (at the repository root), and click *Import*. At the top of the dashboard, pick the stack's Prometheus data
    source in the *Data source* list (named like `grafanacloud-<stack>-prom`). Make a Job on the site and wait a minute or two.

    Grafana Cloud converts the app's OpenTelemetry names into Prometheus names, and the queries use the names worked out
    from its documented rules. Some of those rules and behaviours are not confirmed by Grafana's documentation. Check
    these panels first and, if one is empty or wrong, find the real name in *Explore* (type `job_` or `jobs_` in the
    metric browser) and correct the dashboard file in a pull request:
    - **First, that one Job counts once.** Make exactly one Job, wait until it finishes and two minutes more, and set the
      time range to the last hour: *Jobs finished over time* should show one bar of height 1, and *Users by id* a 1 in
      the matching column (see [Monitoring](#monitoring) for how the panels count).
    - *Wait and run time*: the `_seconds` suffix on `job_wait_seconds_*` and `job_run_seconds_*` (Grafana's page states the suffix
      rule but lists only the unit `By`; `s` becoming `seconds` rests on OpenTelemetry's table), and that a histogram arrives as the
      ordinary `_bucket`, `_sum` and `_count` series with an `le` label (Grafana documents only exponential histograms, which the app doesn't send).
      After a pod restart, the first Job should show its Wait and run time here within two minutes.
    - *Users by id*: the table joins four queries on `user_id`, so a User with no Job of one kind shows an empty cell, and the
      *All Jobs* column that sorts the table sums the cells that have a number. Check the order is busiest first.
    - Every panel: the metrics also carry `job`, `instance`, `service_name`, `service_instance_id` and possibly
      `otel_scope_name` labels; the queries sum them away, so extra labels shouldn't matter.

    The Wait and run time figures themselves rest on the assumption about Runpod's reply described under [Metrics](#metrics).

The **Deploy web** workflow (`.github/workflows/deploy-web.yml`) points the pod at one published image. It needs step 11,
which you can do any time after step 6.

11. **Give Deploy web its key and the pod's id.**
    - Runpod console → *Settings → API Keys → Create API Key*, named for example `deploy-web`. This is a key of its
      own, separate from the app's `RUNPOD_API_KEY` (step 4), so either can be revoked without breaking the other. Give
      it the narrowest access Runpod allows that can still read and edit pods: if the console offers a restricted key
      with pod read and write only, pick that; if not, a *Read / Write* key that is used for nothing else. Copy it once;
      it is a secret, keep it out of the repository and out of chat.
    - On GitHub: the repository's *Settings → Environments → New environment*, named `production`. In it, add the
      secret `RUNPOD_DEPLOY_API_KEY` (the key) and the variable `RUNPOD_WEB_POD_ID` (the pod's id from step 6, the part
      before `-3000` in its proxy URL). The workflow also reads the repository variable `DOCKERHUB_USERNAME` from step 5.

    **To deploy**, go to *Actions → Deploy web → Run workflow* and leave `tag` empty: it deploys the newest image
    published from `main` (the commit of the newest successful Web run there for a push) and names that commit in the
    run's summary. Tick *dry_run* the first time: it does every check and writes the summary without changing anything.

    **To roll back**, run it again and give an earlier full commit SHA as `tag`. The previous run's summary shows the
    image it replaced, and so the SHA to give.

    Every run, dry runs included, first refuses a `tag` that isn't 40 lowercase hex characters and fails if Docker Hub
    has no image with that tag (an anonymous lookup, since the repository is public), before it touches the pod. A real
    run then refuses a pod that isn't running (start it first), leaves a pod that already runs the image alone, and
    otherwise changes only the pod's image, which resets the pod. It then waits until Runpod reports the new image
    running in a container started after the change, which it works out from the pod's uptime, since Runpod keeps the
    pod's `startedAt` at the time the pod was created (so a moment's stale report of the old container doesn't count),
    and then until `/sign-in` answers 200 over the proxy URL; that page answers signed-out visitors without
    redirecting, so a 200 means the app itself answered.

    The workflow runs `node scripts/deploy-web.mjs` in `web/` with `RUNPOD_DEPLOY_API_KEY`, `RUNPOD_WEB_POD_ID`,
    `IMAGE` (the full image reference) and `DRY_RUN` (`true` or `false`). It writes the summary as Markdown to stdout
    and to `$GITHUB_STEP_SUMMARY` when that is set, and its progress to stderr. The tests point it at fakes through
    `RUNPOD_PODS_API_BASE`, `DOCKER_AUTH_BASE`, `DOCKER_REGISTRY_BASE` and `WEB_SITE_URL`, and shorten its waits through
    `DEPLOY_POLL_INTERVAL_MS`, `DEPLOY_START_LIMIT_MS` and `DEPLOY_HEALTH_LIMIT_MS`.

Start and stop the pod by hand. A new image is published, under its commit SHA only, on every push to `main`, and
it doesn't go live by itself: run the **Deploy web** workflow (step 11). If the version needs new migrations,
push them to the hosted project first, since the old pod keeps running until you deploy. Once the pod is on a SHA
tag, delete the stale `latest` tag from the Docker Hub repository by hand; nothing pushes it any more.

## Dealing with a bad User (Owner)

There is no admin page; use the Supabase dashboard, *Authentication → Users*, and find the User
by email.

- **Ban**: open the User's menu (*…*) and choose *Ban user*, with a duration. A banned User can't
  sign in or refresh a session until the ban ends; their Images stay. Choose *Unban user* to undo it.
- **Delete**: choose *Delete user*. This removes the account for good, and with it their Image rows.
  Their PNG files stay in Storage: first copy the User's id from the dashboard and delete the folder
  with that name under *Storage → images*. A deleted User can sign up again with the same email,
  so ban instead when you want them kept out.
