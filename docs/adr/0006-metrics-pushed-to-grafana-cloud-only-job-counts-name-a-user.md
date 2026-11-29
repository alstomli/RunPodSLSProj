# Metrics are pushed to Grafana Cloud, and only Job counts name a User

The web app is the only thing that records metrics, and it pushes them over OTLP to Grafana Cloud's free plan, where the Owner's dashboard lives; nothing that stores or shows metrics runs on the pod. Running Prometheus and Grafana on the pod was considered and dropped: a pod is one container, so both would have to be built into the web image and run beside Node, history would be lost on every restart unless the pod got a volume, and Grafana would need its own public port. Having Grafana Cloud scrape the app was also dropped: it needs a public metrics route carrying User ids, and the pod's URL changes with every new pod. The Worker reports nothing itself; Wait and run time come from Runpod's status replies, which the Job follower already reads.

The counts of Jobs finished and Jobs refused carry the User's id, so the Owner can see what each User does. Nothing else names a User, and no metric carries an email, a prompt or a Job id.

## Consequences

- There is no Prometheus server to run. Grafana Cloud keeps the metrics in a Prometheus-compatible store with 14 days of history, queried with PromQL.
- The free plan allows 10,000 active series. A copy of the app pushes every series it has made since it started, so a User's series stay active while that copy runs. The counts by User cost one series per kind of Job the User has had: typically 2 to 4, at most 9 (completed, cancelled, failed with each of 5 reasons, refused by each of 2 limits). That leaves room for roughly 2,500 to 5,000 Users in the typical case and about 1,100 at worst, half that while two copies run. Timings are measured for the whole site because a histogram per User would cost about 25 series per User and fill the plan at a few hundred.
- Label values come from fixed lists (outcome, failure reason, which limit, which Runpod call), never from error text, or each distinct message would become its own series.
- A User is labelled by id, never by email: an email in a label is personal data that can't be removed from history when the User is deleted. The Owner looks the email up in the Supabase dashboard.
- The Grafana Cloud endpoint and token are optional configuration read when the server starts (ADR 0004). Without them the app sends nothing, which is how local runs, tests and CI work. There is no local Prometheus or Grafana.
- Pushing straight from the app, with no collector, loses points while Grafana Cloud is unreachable. Grafana recommends a collector for production; one would mean a second process in the pod.
- The dashboard is a JSON file in the repository that the Owner imports by hand.
- Per-User Wait and run times aren't on the dashboard. Each Image row stores when it was created and finished.
