# Web app

The web frontend: sign in, make Images, keep a Gallery (spec: GitHub issue #2). The Supabase
project behind it is in [`../database/`](../database/README.md).

Needs Node 22.15 or newer (the OpenTelemetry packages that push the metrics require it) and Docker (for the local Supabase stack).

## Configuration

The variables, their defaults and which are required are in `lib/config.ts`.

`USE_V2_ENDPOINT` picks which Image Endpoint gets every Image Job. The app doesn't record which Endpoint a Job went
to, so after a change the Job follower asks the newly chosen Endpoint about Jobs sent to the other one, and those Jobs
may fail as expired. Change it, and restart, only when no Job is running.

## Working on it

```sh
npm install
npm run supabase -- start  # local Supabase in Docker (see ../database/README.md)
npm run dev:local       # app on http://127.0.0.1:3000 against the local stack; Runpod is never called
npm test                # Vitest: real HTTP routes, local Supabase, fake Runpod
npm run check           # typecheck, lint and npm test: what CI runs on every pull request
npm run test:container  # builds the Docker image and tests a container against the local stack
npm run test:smoke      # Playwright browser tests (see below)
```

`npm run dev:local` takes these options after `--`:

- `--fake-runpod`: a demo Runpod (`scripts/demo-runpod.mjs`, which lists the prompt words that make a Job fail or
  wait like a Cold start) that plays every Job through, and a second one as the Video Endpoint. It reads
  `scripts/demo-video.mp4` relative to the working directory, so run it from `web/`. Without it, Runpod points at a
  port where nothing listens and Videos are off.
- `--port <port>`: another port than 3000.
- `--prod`: the production build (run `npm run build` first).

### Browser smoke test

`npm run test:smoke` takes about 25 s. Its server log and results go to `.next-smoke/`. The first time, install the
browser: `npx playwright install chromium`.

## Deviations from the spec (on purpose)

These differ from, or go beyond, spec #2. They were reviewed and kept; please don't "fix" them.

- **Sign-in has more answers than 401**: 400, 429 and 503, each with a sentence for the User.
- **`/run` is not retried on 5xx** (ADR 0003), though the spec says Runpod's 5xx replies are retried.
- **Test seams in the app.** `GET /api/me` exists for the container test (proves the server acts as the User).
  `processPendingJobs({ userId, now })` lets tests step (and clean up) only their own Jobs and move the clock; a
  clean-up test must always pass `userId`, since the stack is shared. `JOB_FOLLOWER=off` turns the follower's timer
  off. `METRICS_PUSH_INTERVAL_MS` lets a test see a count a moment after it changes; a deployment leaves it unset.

## Metrics

What is measured and why is in `../docs/adr/0006-*.md`; every metric's name, kind and labels are in
`lib/metrics.ts`.

What Runpod's documentation settles about `delayTime` and `executionTime`, read 2026-11-28 without calling the real
Endpoint: the names, which appear in the example `COMPLETED` replies of `/status` and `/runsync`
(<https://docs.runpod.io/serverless/endpoints/operation-reference>). It states no unit: milliseconds is inferred from
the examples (`"delayTime": 31618, "executionTime": 1437`). It doesn't define what they time: that `delayTime` is the
Wait is inferred from the console's "Delay time", the time from entering the queue until a Worker picks the request
up, a Cold start included (<https://docs.runpod.io/serverless/endpoints/job-states>). It shows no failed, cancelled or
timed-out reply, so whether those carry the fields is unknown. The Owner's check against the real site should compare
one real reply with these three assumptions.

The image sets `NEXT_MANUAL_SIG_HANDLE=true`, which hands SIGTERM and SIGINT to the app so it can make its last push
before exiting; Next's own handler would exit before the push arrived. The cost is that requests still in flight at
that moment are cut off, where Next would have let them finish.

## Monitoring

The Owner's dashboard is `../grafana/owner-dashboard.json`: import it into Grafana Cloud (step 10 under
[Deploying](#deploying-steps-only-the-owner-can-do)).

Caveats of how the panels count:

- A Job lands in the bar of the first push that carries it. Pushes drift against the steps, so now and then a step
  holds no push and its Job shows one bar later, beside the next one. After a gap in the pushes, all the Jobs of the
  gap show in the first bar after it.
- *Wait and run time* covers the hour up to each point, so that a 95th percentile has enough Jobs to mean something.
  One Job holds the lines level for an hour after it finishes, and a point is empty when no Job finished in the hour
  before it. The figures are exact only to a bucket's width.
- A copy whose pushes stop for more than an hour and then resume (Grafana Cloud unreachable all that time) has its
  whole count counted again in the first bar after the gap. A shorter gap, or a restart, counts nothing twice.
- **With two copies running different Site limits, the dashboard shows the higher one, but the lower one is what holds
  Jobs back**, so Jobs can be refused while the panel still shows room.
- **A deleted or banned User's id stays** in the table and the charts until Grafana Cloud's retention (ADR 0006) drops it.

The Grafana Cloud free plan, beyond what ADR 0006 says, as its pricing page read on 2026-11-28: a series stays active
for 20 minutes after its last data point, so a restart within the last 20 minutes counts each User's series twice; the
rest of the site costs about 40 series; 3 Grafana users. **What happens above 10,000 series is not documented**; keep
an eye on the usage figures in Grafana Cloud as Users sign up.

## Container image

```sh
docker build -t runpodslsproj-web .
docker run --rm -p 3000:3000 \
  -e SUPABASE_URL -e SUPABASE_ANON_KEY -e SUPABASE_SERVICE_ROLE_KEY \
  -e RUNPOD_API_KEY -e RUNPOD_ENDPOINT_ID \
  runpodslsproj-web
```

(`-e NAME` passes the value from your shell.) Against the local Supabase stack, use
`http://host.docker.internal:54321` as `SUPABASE_URL`, since `127.0.0.1` inside the container
is the container itself.

## Deploying (steps only the owner can do)

> **Before deploying this version: download any Images you want to keep.** The first clean-up
> after deployment deletes every existing Image older than 7 days, the Owner's included, and
> they can't be brought back.

Never put a real email address, password or key in this repository.

1. **Create the Supabase project** at [supabase.com](https://supabase.com) (the free plan is
   enough).
   Note the project URL, the anon key and the service role key (dashboard: *Project Settings →
   API Keys*; the service role key is a secret, keep it out of the repository).
   Under *Authentication → Sign In / Providers*, keep *Allow new users to sign up* switched on,
   and under *Email* switch off *Confirm email*, so a new User is signed straight in. Keep the
   minimum password length at 6.
2. **Apply the migrations**: follow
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
     `RUNPOD_API_KEY_V2`, with the key as a Secret like `RUNPOD_API_KEY`.

   The app is then at `https://<pod id>-3000.proxy.runpod.net`. Sign in with the User from step 3.
   If the pod's logs say `Missing environment variable(s): ...`, add that variable and restart.

Monitoring is optional and stays off until steps 7 to 9 are done; the app works without it. Do them after step 6, then
follow GitHub issue #51 to check them against the real site.

7. **Create a Grafana Cloud stack** at [grafana.com](https://grafana.com) (the free plan is enough). Note which region
   you pick.
8. **Generate the token and the headers.** In the stack, open the *OpenTelemetry* tile and click *Configure*.
   Follow its instructions to generate an authentication token; it then shows the values for
   `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`. The token is a secret:
   keep it out of the repository and out of chat.
   - **Headers value in a Runpod Secret**: Runpod console → *Secrets* → create a Secret, say `grafana_otlp_headers`,
     holding the value of `OTEL_EXPORTER_OTLP_HEADERS` exactly as the tile gives it (it looks like
     `Authorization=Basic%20<token>`). The pod reads it as `{{ RUNPOD_SECRET_grafana_otlp_headers }}`.
   - The endpoint is not secret: it looks like `https://otlp-gateway-<region>.grafana.net/otlp`.
   - The protocol variable is not needed: the app always sends JSON over HTTP.
9. **Set the two variables on the pod** (edit the pod from step 6 and restart it):

   | Variable | Value |
   |---|---|
   | `OTEL_EXPORTER_OTLP_ENDPOINT` | the endpoint from the tile |
   | `OTEL_EXPORTER_OTLP_HEADERS` | `{{ RUNPOD_SECRET_grafana_otlp_headers }}` (the Secret from step 8) |

   If the pod's logs say `Metrics: a push to Grafana Cloud failed`, check the endpoint and the token.
10. **Import the dashboard**: in Grafana, *Dashboards → New → Import → Upload dashboard JSON file*, choose
    `../grafana/owner-dashboard.json`, and click *Import*. At the top of the dashboard, pick the stack's Prometheus data
    source in the *Data source* list (named like `grafanacloud-<stack>-prom`). Make a Job on the site and wait a minute or two.

    Grafana Cloud converts the app's OpenTelemetry names into Prometheus names, and the queries use the names worked out
    from its documented rules. Some of those rules and behaviours are not confirmed by Grafana's documentation. Check
    these panels first and, if one is empty or wrong, find the real name in *Explore* (type `job_` or `jobs_` in the
    metric browser) and correct the dashboard file in a pull request:
    - **First, that one Job counts once.** Make exactly one Job, wait until it finishes and two minutes more, and set the
      time range to the last hour: *Jobs finished over time* should show one bar of height 1, and *Users by id* a 1 in
      the matching column.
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
    published from `main` and names that commit in the run's summary. Tick *dry_run* the first time: it does every
    check and writes the summary without changing anything. Start the pod first; a real run refuses a pod that isn't
    running.

    **To roll back**, run it again and give an earlier full commit SHA as `tag`. The previous run's summary shows the
    image it replaced, and so the SHA to give.

Start and stop the pod by hand.

## Dealing with a bad User (Owner)

There is no admin page; use the Supabase dashboard, *Authentication → Users*, and find the User
by email.

- **Ban**: open the User's menu (*…*) and choose *Ban user*, with a duration. A banned User can't
  sign in or refresh a session until the ban ends; their Images stay. Choose *Unban user* to undo it.
- **Delete**: choose *Delete user*. This removes the account for good, and with it their Image rows.
  Their PNG files stay in Storage: first copy the User's id from the dashboard and delete the folder
  with that name under *Storage → images*. A deleted User can sign up again with the same email,
  so ban instead when you want them kept out.
