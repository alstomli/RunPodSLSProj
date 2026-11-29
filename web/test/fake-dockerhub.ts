import http from "node:http";

export type DockerRequest = { method: string; path: string; authorization: string | undefined };

const TOKEN = "fake-pull-token";

// A fake of Docker Hub's anonymous pull flow: GET /auth/token hands out a pull token without any credentials,
// and GET /registry/v2/<repository>/manifests/<tag> answers 200 only for a published tag, with that token.
export class FakeDockerHub {
  readonly requests: DockerRequest[] = [];
  private published = new Set<string>();

  private constructor(
    private readonly server: http.Server,
    readonly url: string,
  ) {}

  static async start(): Promise<FakeDockerHub> {
    const holder: { fake?: FakeDockerHub } = {};
    const server = http.createServer((req, res) => holder.fake!.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("The fake Docker Hub isn't listening on a TCP port");
    holder.fake = new FakeDockerHub(server, `http://127.0.0.1:${address.port}`);
    return holder.fake;
  }

  get authBase() {
    return `${this.url}/auth`;
  }

  get registryBase() {
    return `${this.url}/registry`;
  }

  // Each entry is "<repository>:<tag>", such as "someone/runpodslsproj-web:abc".
  script(published: string[]) {
    this.published = new Set(published);
    this.requests.length = 0;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", this.url);
    this.requests.push({ method: req.method ?? "GET", path: url.pathname, authorization: req.headers.authorization });
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (url.pathname === "/auth/token") return reply(200, { token: TOKEN });
    const manifest = /^\/registry\/v2\/(.+)\/manifests\/([^/]+)$/.exec(url.pathname);
    if (manifest) {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { errors: [{ code: "UNAUTHORIZED" }] });
      return this.published.has(`${manifest[1]}:${manifest[2]}`) ? reply(200, {}) : reply(404, { errors: [{ code: "MANIFEST_UNKNOWN" }] });
    }
    reply(404, {});
  }
}
