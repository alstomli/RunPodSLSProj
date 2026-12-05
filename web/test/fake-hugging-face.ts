import http from "node:http";

export const TEST_HF_TOKEN = "hf_test-adapter-read-token";

export type HuggingFaceRequest = { host: "hub" | "cdn"; path: string; authorization: string | undefined };

type Script = {
  repo: string;
  files: Record<string, Buffer>;
  answer?: number;
  redirectToCdn?: boolean;
};

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake Hugging Face isn't listening on a TCP port");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

export class FakeHuggingFace {
  readonly requests: HuggingFaceRequest[] = [];
  private current: Script = { repo: "", files: {} };

  private constructor(
    private readonly hub: http.Server,
    readonly url: string,
    private readonly cdn: http.Server,
    private readonly cdnUrl: string,
  ) {}

  static async start(): Promise<FakeHuggingFace> {
    const holder: { fake?: FakeHuggingFace } = {};
    const hub = await listen((req, res) => holder.fake!.handleHub(req, res));
    const cdn = await listen((req, res) => holder.fake!.handleCdn(req, res));
    holder.fake = new FakeHuggingFace(hub.server, hub.url, cdn.server, cdn.url);
    return holder.fake;
  }

  script(script: Script) {
    this.current = script;
    this.requests.length = 0;
  }

  async close(): Promise<void> {
    for (const server of [this.hub, this.cdn]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private fileAt(path: string): Buffer | undefined {
    const prefix = `/${this.current.repo}/resolve/main/`;
    if (!path.startsWith(prefix)) return undefined;
    return this.current.files[decodeURIComponent(path.slice(prefix.length))];
  }

  private handleHub(req: http.IncomingMessage, res: http.ServerResponse) {
    const path = new URL(req.url ?? "/", this.url).pathname;
    this.requests.push({ host: "hub", path, authorization: req.headers.authorization });
    if (this.current.answer !== undefined) return res.writeHead(this.current.answer).end("fake answer");
    if (req.headers.authorization !== `Bearer ${TEST_HF_TOKEN}`) return res.writeHead(401).end("unauthorized");
    const file = this.fileAt(path);
    if (file === undefined) return res.writeHead(404).end("Entry not found");
    if (this.current.redirectToCdn) return res.writeHead(302, { Location: `${this.cdnUrl}/signed${path}?expires=soon` }).end();
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": file.length }).end(file);
  }

  private handleCdn(req: http.IncomingMessage, res: http.ServerResponse) {
    const path = new URL(req.url ?? "/", this.cdnUrl).pathname;
    this.requests.push({ host: "cdn", path, authorization: req.headers.authorization });
    const file = this.fileAt(path.replace(/^\/signed/, ""));
    if (file === undefined) return res.writeHead(404).end("not found");
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": file.length }).end(file);
  }
}
