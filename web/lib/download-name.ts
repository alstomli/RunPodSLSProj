import type { EndpointName } from "./config";

const MAX_SLUG = 50;

const EXTENSIONS = { image: "png", video: "mp4" } as const satisfies Record<EndpointName, string>;

export function downloadFileName(prompt: string, seed: number, kind: EndpointName = "image"): string {
  const slug = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/, "");
  return `${slug || kind}_seed${seed}.${EXTENSIONS[kind]}`;
}
