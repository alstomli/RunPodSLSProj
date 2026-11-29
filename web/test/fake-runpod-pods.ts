import http from "node:http";

export const TEST_POD = { apiKey: "test-deploy-key", id: "test-web-pod" };

export const POD_CREATED_AT = "2026-11-28T10:00:00.000Z";
export const OLD_CONTAINER_UPTIME_S = 3600;
const PROXY_HAS_NOTHING_TO_REACH = 502;

export type RecordedRequest = {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
};

type Pod = { image: string; status: string };

type Script = {
  pod: Pod;
  staleRunningReadsAfterPatch?: number;
  statusesAfterPatch?: string[];
  apiAnswer?: number;
  siteAnswer?: number;
};

function jsonOrText(text: string): unknown {
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function imageOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("image" in body)) return undefined;
  return typeof body.image === "string" ? body.image : undefined;
}

export class FakeRunpodPods {
  readonly requests: RecordedRequest[] = [];
  private pod: Pod = { image: "", status: "RUNNING" };
  private containerStartedAtMs = Date.now() - OLD_CONTAINER_UPTIME_S * 1000;
  private staleRunningReadsAfterPatch = 0;
  private statusesAfterPatch: string[] = ["RUNNING"];
  private apiAnswer: number | undefined;
  private siteAnswer = 200;
  private patched = false;
  private newContainerStarted = false;

  private constructor(
    private readonly server: http.Server,
    readonly url: string,
  ) {}

  static async start(): Promise<FakeRunpodPods> {
    const holder: { fake?: FakeRunpodPods } = {};
    const server = http.createServer((req, res) => holder.fake!.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("The fake Runpod pods API isn't listening on a TCP port");
    holder.fake = new FakeRunpodPods(server, `http://127.0.0.1:${address.port}`);
    return holder.fake;
  }

  get apiBase() {
    return `${this.url}/v2`;
  }

  get siteUrl() {
    return `${this.url}/site`;
  }

  get patches() {
    return this.requests.filter((request) => request.method === "PATCH");
  }

  get siteRequests() {
    return this.requests.filter((request) => request.path.startsWith("/site/"));
  }

  script({ pod, staleRunningReadsAfterPatch = 0, statusesAfterPatch = ["RUNNING"], apiAnswer, siteAnswer = 200 }: Script) {
    this.pod = { ...pod };
    this.containerStartedAtMs = Date.now() - OLD_CONTAINER_UPTIME_S * 1000;
    this.staleRunningReadsAfterPatch = staleRunningReadsAfterPatch;
    this.statusesAfterPatch = [...statusesAfterPatch];
    this.apiAnswer = apiAnswer;
    this.siteAnswer = siteAnswer;
    this.patched = false;
    this.newContainerStarted = false;
    this.requests.length = 0;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private advanceAfterPatch() {
    if (this.staleRunningReadsAfterPatch > 0) {
      this.staleRunningReadsAfterPatch -= 1;
      this.pod.status = "RUNNING";
      return;
    }
    const wasRunningNewContainer = this.newContainerStarted;
    this.pod.status = this.statusesAfterPatch.length > 1 ? this.statusesAfterPatch.shift()! : this.statusesAfterPatch[0];
    this.newContainerStarted = this.pod.status === "RUNNING";
    if (this.newContainerStarted && !wasRunningNewContainer) this.containerStartedAtMs = Date.now();
  }

  private podAsRunpodReportsIt() {
    const runtime = this.pod.status === "RUNNING" ? { uptime: Math.floor((Date.now() - this.containerStartedAtMs) / 1000) } : null;
    return { id: TEST_POD.id, ...this.pod, startedAt: POD_CREATED_AT, runtime };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const path = new URL(req.url ?? "/", this.url).pathname;
    const method = req.method ?? "GET";
    const body = jsonOrText(Buffer.concat(chunks).toString("utf8"));
    this.requests.push({ method, path, authorization: req.headers.authorization, body });

    if (path.startsWith("/site/")) {
      res.writeHead(this.pod.status === "RUNNING" ? this.siteAnswer : PROXY_HAS_NOTHING_TO_REACH, { "Content-Type": "text/html" });
      res.end("<html></html>");
      return;
    }

    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (this.apiAnswer !== undefined) return reply(this.apiAnswer, { error: `fake answer ${this.apiAnswer}` });
    if (req.headers.authorization !== `Bearer ${TEST_POD.apiKey}`) return reply(401, { error: "unauthorized" });
    if (path !== `/v2/pods/${TEST_POD.id}`) return reply(404, { error: "pod not found" });

    if (method === "GET") {
      if (this.patched) this.advanceAfterPatch();
      return reply(200, this.podAsRunpodReportsIt());
    }
    if (method === "PATCH") {
      const image = imageOf(body);
      if (image === undefined) return reply(400, { error: "image must be a string" });
      this.pod.image = image;
      this.patched = true;
      return reply(200, this.podAsRunpodReportsIt());
    }
    reply(405, { error: "method not allowed" });
  }
}
