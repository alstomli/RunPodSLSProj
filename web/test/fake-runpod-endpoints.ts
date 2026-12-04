import http from "node:http";

export const TEST_DEPLOY_KEY = "test-endpoint-deploy-key";

const LIST_PAGE_SIZE = 2;

export type RecordedRequest = {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
};

type Endpoint = { id: string; name: string };

type FlashEnvironment = { name: string; endpoints: Endpoint[] };

type Script = {
  endpoints: Endpoint[];
  app?: { name: string; environments: FlashEnvironment[] };
  apiAnswer?: number;
  // The account's Endpoints once a real `rp flash deploy` has run; unchanged when not given.
  endpointsAfterDeploy?: Endpoint[];
};

function jsonOrText(text: string): unknown {
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function graphqlQueryOf(body: unknown): { query: string; variables: Record<string, unknown> } | undefined {
  if (typeof body !== "object" || body === null || !("query" in body) || typeof body.query !== "string") return undefined;
  const variables = "variables" in body && typeof body.variables === "object" && body.variables !== null ? { ...body.variables } : {};
  return { query: body.query, variables };
}

export class FakeRunpodEndpoints {
  readonly requests: RecordedRequest[] = [];
  private endpoints: Endpoint[] = [];
  private app: Script["app"];
  private apiAnswer: number | undefined;
  private endpointsAfterDeploy: Endpoint[] | undefined;
  deploys = 0;

  private constructor(
    private readonly server: http.Server,
    readonly url: string,
  ) {}

  static async start(): Promise<FakeRunpodEndpoints> {
    const holder: { fake?: FakeRunpodEndpoints } = {};
    const server = http.createServer((req, res) => holder.fake!.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("The fake Runpod API isn't listening on a TCP port");
    holder.fake = new FakeRunpodEndpoints(server, `http://127.0.0.1:${address.port}`);
    return holder.fake;
  }

  get changingRequests() {
    return this.requests.filter((request) => {
      if (request.method === "GET") return false;
      const graphql = request.method === "POST" && request.path === "/graphql" ? graphqlQueryOf(request.body) : undefined;
      return !graphql || !/^\s*query\b/.test(graphql.query);
    });
  }

  script({ endpoints, app, apiAnswer, endpointsAfterDeploy }: Script) {
    this.endpoints = endpoints.map((endpoint) => ({ ...endpoint }));
    this.app = app;
    this.apiAnswer = apiAnswer;
    this.endpointsAfterDeploy = endpointsAfterDeploy?.map((endpoint) => ({ ...endpoint }));
    this.deploys = 0;
    this.requests.length = 0;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private endpointAsRunpodReportsIt(endpoint: Endpoint) {
    return {
      id: endpoint.id,
      name: endpoint.name,
      type: "QUEUE",
      templateId: `template-${endpoint.id}`,
      workers: { min: 0, max: 1 },
      gpu: { pools: ["ADA_48_PRO"], count: 1 },
    };
  }

  private flashAppByName(name: unknown) {
    if (this.app === undefined || this.app.name !== name) {
      return { data: null, errors: [{ message: `flash app ${String(name)} not found` }] };
    }
    return {
      data: {
        flashAppByName: {
          id: `app-${this.app.name}`,
          name: this.app.name,
          flashEnvironments: this.app.environments.map((environment) => ({
            id: `environment-${environment.name}`,
            name: environment.name,
            state: "HEALTHY",
            activeBuildId: "build-1",
            endpoints: environment.endpoints.map((endpoint) => ({ ...endpoint, template: { name: `template-${endpoint.id}` } })),
          })),
        },
      },
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const path = new URL(req.url ?? "/", this.url).pathname;
    const method = req.method ?? "GET";
    const body = jsonOrText(Buffer.concat(chunks).toString("utf8"));
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    // The fake rp's report of a real deploy: not a request to Runpod, so it isn't recorded.
    if (path === "/fake/flash-deploy" && method === "POST") {
      this.deploys += 1;
      if (this.endpointsAfterDeploy) this.endpoints = this.endpointsAfterDeploy.map((endpoint) => ({ ...endpoint }));
      return reply(200, {});
    }
    this.requests.push({ method, path, authorization: req.headers.authorization, body });

    if (this.apiAnswer !== undefined) return reply(this.apiAnswer, { error: `fake answer ${this.apiAnswer}` });
    if (req.headers.authorization !== `Bearer ${TEST_DEPLOY_KEY}`) return reply(401, { error: "unauthorized" });

    if (path === "/graphql" && method === "POST") {
      const graphql = graphqlQueryOf(body);
      if (graphql === undefined || !/^\s*query\s+getFlashAppByName\b/.test(graphql.query)) {
        return reply(200, { data: null, errors: [{ message: "the fake only answers getFlashAppByName" }] });
      }
      return reply(200, this.flashAppByName(graphql.variables.flashAppName));
    }

    const byId = path.match(/^\/v2\/serverless\/([^/]+)$/);
    if (byId && method === "GET") {
      const endpoint = this.endpoints.find((candidate) => candidate.id === decodeURIComponent(byId[1]));
      if (!endpoint) return reply(404, { error: "endpoint not found" });
      return reply(200, this.endpointAsRunpodReportsIt(endpoint));
    }
    if (path === "/v2/serverless" && method === "GET") {
      // Pages as Runpod's REST API does (runpod's rp_cli/api.py list_all), two Endpoints a page.
      const start = Number(new URL(req.url ?? "/", this.url).searchParams.get("cursor") ?? "0");
      const end = start + LIST_PAGE_SIZE;
      return reply(200, {
        endpoints: this.endpoints.slice(start, end).map((endpoint) => this.endpointAsRunpodReportsIt(endpoint)),
        pagination: { hasNextPage: end < this.endpoints.length, nextCursor: end < this.endpoints.length ? String(end) : null },
      });
    }
    reply(405, { error: "the fake answers only reads" });
  }
}
