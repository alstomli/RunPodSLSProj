# The pod runs a pinned commit SHA that the Owner deploys by hand, never `latest`

Every web image is published under its full commit SHA only, and the pod is pointed at one SHA by the Deploy web workflow, started by hand. With a moving `latest` tag, a restart of the pod could change what runs, and a merge to `main` put new code in front of Users the next time the pod restarted, before the Owner could push the migrations that code needs to the hosted project. A SHA tag always means one fixed version, so a restart changes nothing, and the Owner pushes migrations first and deploys second.

## Consequences

- Publishing never changes the running site; only a run of Deploy web does. A new version isn't live until someone runs it.
- Rolling back is deploying an earlier SHA; the workflow's summary names the image it replaced.
- The old `latest` tag on Docker Hub is stale. Delete it by hand once the pod is on a SHA tag, so nobody deploys it by mistake.
- Deploying is manual by choice, not automatic after publish: an automatic deploy would bring back the order problem, new code before its migrations.
