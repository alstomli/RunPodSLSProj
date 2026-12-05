import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_PUSH_INTERVAL_MS } from "@/lib/config";
import { METRICS, USER_ID_LABEL, type MetricDefinition as Definition } from "@/lib/metrics";

const DASHBOARD_FILE = path.resolve(__dirname, "..", "grafana", "owner-dashboard.json");

const MIN_SCHEMA_VERSION = 39;

const PROMETHEUS_KEYWORDS = new Set(["by", "without", "on", "ignoring", "group_left", "group_right", "bool", "offset", "and", "or", "unless"]);

const LABELS_ON_EVERY_SERIES = ["job", "instance", "service_name", "service_instance_id"];

type Dashboard = {
  id?: unknown;
  schemaVersion?: unknown;
  templating?: { list?: { type?: string; name?: string; query?: string }[] };
  panels?: Panel[];
};

type Panel = {
  title?: string;
  type?: string;
  datasource?: { type?: string; uid?: string };
  targets?: Target[];
  transformations?: { id?: string; options?: { renameByName?: Record<string, string> } }[];
};

type Target = { refId?: string; expr?: string; interval?: string; instant?: boolean; datasource?: { type?: string; uid?: string } };

const LONGEST_PUSH_GAP = "1h";

function countOver(selector: string, window: string) {
  return `last_over_time(${selector}[${window}]) - (last_over_time(${selector}[${LONGEST_PUSH_GAP}] offset ${window}) or last_over_time(${selector}[${window}]) * 0)`;
}

function withoutWhitespace(expr: string) {
  return expr.replace(/\s/g, "");
}

const WAIT_AND_RUN_TIME_WINDOW = "1h";

function isCounter(series: string) {
  return series.endsWith("_total");
}

function isHistogram(series: string) {
  return /_(bucket|sum|count)$/.test(series);
}

function isCumulative(series: string) {
  return isCounter(series) || isHistogram(series);
}

function countWindow(target: Target) {
  if (target.instant) return "$__range";
  return parseQuery(target.expr ?? "").names.some(isHistogram) ? WAIT_AND_RUN_TIME_WINDOW : "$__interval";
}

function seriesNotCountedEndMinusStart(expr: string, window: string): string[] {
  let rest = withoutWhitespace(expr);
  const selectors = new Set([...rest.matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?/g)].filter((match) => isCumulative(match[1])).map((match) => match[0]));
  for (const selector of selectors) rest = rest.split(withoutWhitespace(countOver(selector, window))).join("");
  return [...new Set([...rest.matchAll(/[a-zA-Z_:][a-zA-Z0-9_:]*/g)].map((match) => match[0]).filter(isCumulative))];
}

function prometheusName(otlpName: string) {
  return otlpName.replace(/[.-]/g, "_");
}

function seriesNames(definition: Definition): string[] {
  let base = prometheusName(definition.name);
  if (definition.unit === "s") base += "_seconds";
  else if (definition.unit !== "") throw new Error(`${definition.name} has the unit "${definition.unit}", which the dashboard test doesn't know how Grafana converts`);
  if (definition.kind === "counter") return [`${base}_total`];
  if (definition.kind === "gauge") return [base];
  return [`${base}_bucket`, `${base}_sum`, `${base}_count`];
}

function labelValues(definition: Definition): Map<string, readonly string[]> {
  const labels = new Map<string, readonly string[]>(Object.entries(definition.labels).map(([name, values]) => [prometheusName(name), values]));
  if (definition.namesUser) labels.set(prometheusName(USER_ID_LABEL), []);
  return labels;
}

function allowedLabels(definition: Definition, series: string) {
  const labels = new Set([...labelValues(definition).keys(), ...LABELS_ON_EVERY_SERIES]);
  if (series.endsWith("_bucket")) labels.add("le");
  return labels;
}

const DEFINITIONS = Object.values(METRICS);

function parseQuery(expr: string) {
  const labels = new Set<string>();
  const matchers: { label: string; operator: string; value: string }[] = [];
  let rest = expr.replace(/\{([^}]*)\}/g, (_, body: string) => {
    for (const match of body.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*"([^"]*)"/g)) {
      labels.add(match[1]);
      matchers.push({ label: match[1], operator: match[2], value: match[3] });
    }
    return "";
  });
  rest = rest.replace(/\b(?:by|without|on|ignoring|group_left|group_right)\s*\(([^)]*)\)/g, (_, list: string) => {
    for (const name of list.split(",").map((item) => item.trim()).filter(Boolean)) labels.add(name);
    return "";
  });
  rest = rest.replace(/\[[^\]]*\]/g, "").replace(/"[^"]*"/g, "").replace(/\$\w+/g, "");
  const names = [...rest.matchAll(/\b[a-zA-Z_:][a-zA-Z0-9_:]*\b(?!\s*\()/g)].map((match) => match[0]).filter((name) => !PROMETHEUS_KEYWORDS.has(name));
  return { names, labels, matchers };
}

function problemsWith(dashboard: Dashboard): string[] {
  const problems: string[] = [];
  const known = new Map<string, Definition>();
  for (const definition of DEFINITIONS) for (const series of seriesNames(definition)) known.set(series, definition);
  const queried = new Set<string>();

  if (typeof dashboard.schemaVersion !== "number" || dashboard.schemaVersion < MIN_SCHEMA_VERSION) problems.push("schemaVersion is missing or too old");
  if (dashboard.id !== null && dashboard.id !== undefined) problems.push("the dashboard has a fixed id");
  const variable = dashboard.templating?.list?.find((item) => item.type === "datasource" && item.query === "prometheus" && item.name === "datasource");
  if (!variable) problems.push("no data source variable named datasource of type prometheus");

  const panels = dashboard.panels ?? [];
  for (const panel of panels) {
    const title = panel.title ?? "(untitled)";
    if (/cold start/i.test(title)) problems.push(`panel "${title}" is titled with Cold start; the glossary says Wait`);
    const sources = [panel.datasource, ...(panel.targets ?? []).map((target) => target.datasource)];
    for (const source of sources) {
      if (source?.type !== "prometheus" || source.uid !== "${datasource}") problems.push(`panel "${title}" doesn't use the data source variable`);
    }
    if (!panel.targets?.length) problems.push(`panel "${title}" has no query`);
    for (const target of panel.targets ?? []) {
      const { names, labels, matchers } = parseQuery(target.expr ?? "");
      if (names.length === 0) problems.push(`panel "${title}" has a query with no metric`);
      const allowed = new Set<string>();
      const values = new Map<string, readonly string[]>();
      for (const name of names) {
        const definition = known.get(name);
        if (!definition) {
          problems.push(`panel "${title}" queries ${name}, which the app doesn't emit`);
          continue;
        }
        queried.add(name);
        for (const label of allowedLabels(definition, name)) allowed.add(label);
        for (const [label, list] of labelValues(definition)) values.set(label, list);
      }
      for (const series of seriesNotCountedEndMinusStart(target.expr ?? "", countWindow(target))) {
        problems.push(`panel "${title}" counts ${series} other than as its value at the end of ${countWindow(target)} minus its value at the start`);
      }
      for (const label of labels) {
        if (!allowed.has(label)) problems.push(`panel "${title}" uses the label ${label}, which the app doesn't emit`);
      }
      for (const { label, operator, value } of matchers) {
        const list = values.get(label);
        if ((operator === "=" || operator === "!=") && list && list.length > 0 && !list.includes(value)) {
          problems.push(`panel "${title}" matches ${label}="${value}", which the app never emits`);
        }
      }
    }
  }

  for (const definition of DEFINITIONS) {
    if (!seriesNames(definition).some((series) => queried.has(series))) problems.push(`no panel shows ${definition.name}`);
  }
  return problems;
}

function load(): Dashboard {
  return JSON.parse(fs.readFileSync(DASHBOARD_FILE, "utf8"));
}

function targets(): Target[] {
  return (load().panels ?? []).flatMap((panel) => panel.targets ?? []);
}

const GRAFANA_DURATION_UNITS_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 };

function durationMs(duration: string | undefined) {
  const match = duration?.match(/^(\d+)([smh])$/);
  return match ? Number(match[1]) * GRAFANA_DURATION_UNITS_MS[match[2]] : undefined;
}

function withFirstQueryEdited(edit: (expr: string) => string) {
  const dashboard = load();
  const target = dashboard.panels?.flatMap((panel) => panel.targets ?? []).find((query) => query.expr);
  if (!target?.expr) throw new Error("the dashboard has no query");
  target.expr = edit(target.expr);
  return dashboard;
}

describe("the Owner's dashboard", () => {
  it("queries only series the app emits, with labels it emits, and shows every metric", () => {
    expect(problemsWith(load())).toEqual([]);
  });

  it("has the seven panels, with Wait titled Wait", () => {
    const panels = load().panels ?? [];
    expect(panels).toHaveLength(7);
    expect(panels.map((panel) => panel.title).some((title) => /\bWait\b/.test(title ?? ""))).toBe(true);
  });

  it("names the series Grafana makes from each definition", () => {
    expect(DEFINITIONS.flatMap(seriesNames).sort()).toEqual(
      [
        "follower_runs_failed_total",
        "job_run_seconds_bucket",
        "job_run_seconds_count",
        "job_run_seconds_sum",
        "job_wait_seconds_bucket",
        "job_wait_seconds_count",
        "job_wait_seconds_sum",
        "jobs_finished_total",
        "jobs_refused_total",
        "runpod_calls_failed_total",
        "site_jobs_counted",
        "site_limit",
        "site_video_limit",
        "site_videos_counted",
      ].sort(),
    );
  });

  it("shows the Jobs counted and the Site limit as numbers, not only as a share", () => {
    const exprs = targets().map((target) => target.expr?.replace(/\s/g, ""));
    expect(exprs, "the Jobs counted on their own").toContain("max(site_jobs_counted)");
    expect(exprs, "the Site limit on its own").toContain("max(site_limit)");
  });

  it("splits the failed calls to Runpod by call and by HTTP status", () => {
    const failedCalls = targets().filter((target) => target.expr?.includes(seriesNames(METRICS.runpodCallsFailed)[0]));
    expect(failedCalls).not.toHaveLength(0);
    for (const target of failedCalls) expect([...parseQuery(target.expr ?? "").labels].sort()).toEqual(["call", "status"]);
  });

  it("titles each column of the per-User table for the Jobs it holds", () => {
    const table = load().panels?.find((panel) => panel.type === "table");
    const titles = Object.assign({}, ...(table?.transformations ?? []).map((step) => step.options?.renameByName ?? {}));
    const columns = (table?.targets ?? []).map((target) => {
      const { names, matchers } = parseQuery(target.expr ?? "");
      const outcome = matchers.find((matcher) => matcher.label === "outcome")?.value;
      return { title: titles[`Value #${target.refId}`], holds: outcome ?? (names.includes("jobs_refused_total") ? "refused" : names.join()) };
    });
    expect(columns.map(({ title }) => String(title).toLowerCase())).toEqual(columns.map(({ holds }) => holds));
  });

  it("counts each bar over exactly its own step, with a Min step of the push interval, so one event lands in one bar", () => {
    const bars = (load().panels ?? []).filter((panel) => panel.type === "timeseries" && (panel.targets ?? []).some((target) => parseQuery(target.expr ?? "").names.some(isCounter)));
    expect(bars.map((panel) => panel.title)).toEqual(["Jobs finished over time, by outcome", "Failed Jobs, by reason", "Failed calls to Runpod, and failed Job follower runs"]);
    for (const target of bars.flatMap((panel) => panel.targets ?? [])) {
      expect(target.instant, `${target.expr} is a range query`).toBeFalsy();
      expect(durationMs(target.interval), `Min step of ${target.expr}`).toBe(DEFAULT_PUSH_INTERVAL_MS);
    }
  });

  it("counts the per-User table over the whole chosen period, as one value per User", () => {
    const table = load().panels?.find((panel) => panel.type === "table");
    expect(table?.targets).toHaveLength(4);
    for (const target of table?.targets ?? []) expect(target.instant, `${target.expr} is an instant query`).toBe(true);
  });

  it("takes the median and 95th percentile of Wait and of run time over the Jobs finished in the hour up to each point", () => {
    const panel = load().panels?.find((each) => /\bWait\b/.test(each.title ?? ""));
    const quantiles = (panel?.targets ?? []).map((target) => withoutWhitespace(target.expr ?? ""));
    const expected = [METRICS.jobWait, METRICS.jobRun].flatMap((definition) =>
      ["0.5", "0.95"].map((quantile) => withoutWhitespace(`histogram_quantile(${quantile}, sum by (le) (${countOver(seriesNames(definition)[0], WAIT_AND_RUN_TIME_WINDOW)}))`)),
    );
    expect(quantiles).toEqual(expected);
  });

  it("fails on Wait taken with rate(), which misses the first Job after a pod start", () => {
    const dashboard = load();
    const target = dashboard.panels?.flatMap((panel) => panel.targets ?? []).find((query) => query.expr?.includes("job_wait_seconds_bucket"));
    if (!target) throw new Error("no query for Wait");
    target.expr = "histogram_quantile(0.5, sum by (le) (rate(job_wait_seconds_bucket[$__rate_interval])))";
    expect(problemsWith(dashboard).join("\n")).toContain(`counts job_wait_seconds_bucket other than as its value at the end of ${WAIT_AND_RUN_TIME_WINDOW}`);
  });

  it("fails on a count taken with increase(), which misses the first count of a new series", () => {
    const dashboard = load();
    const target = dashboard.panels?.flatMap((panel) => panel.targets ?? []).find((query) => query.expr?.includes('outcome="completed"'));
    if (!target) throw new Error("no query for completed Jobs");
    target.expr = 'sum by (user_id) (increase(jobs_finished_total{outcome="completed"}[$__range]))';
    expect(problemsWith(dashboard).join("\n")).toContain("counts jobs_finished_total other than as its value at the end of $__range minus its value at the start");
  });

  it("fails on a bar that looks back further than its own step, which would show one event in several bars", () => {
    const dashboard = load();
    const target = dashboard.panels?.flatMap((panel) => panel.targets ?? []).find((query) => !query.instant && query.expr?.includes("jobs_finished_total"));
    if (!target?.expr) throw new Error("no bar of Jobs finished");
    target.expr = target.expr.replaceAll("$__interval", "$__rate_interval");
    expect(problemsWith(dashboard).join("\n")).toContain("counts jobs_finished_total other than as its value at the end of $__interval");
  });

  it("fails on a metric name the app doesn't emit", () => {
    const problems = problemsWith(withFirstQueryEdited((expr) => `${expr} + jobs_finished`));
    expect(problems.join("\n")).toContain("jobs_finished, which the app doesn't emit");
  });

  it("fails on a label name the app doesn't emit", () => {
    const dashboard = load();
    const target = dashboard.panels?.flatMap((panel) => panel.targets ?? []).find((query) => query.expr?.includes("jobs_finished_total"));
    if (!target?.expr) throw new Error("no jobs_finished_total query");
    target.expr = target.expr.replace(/sum by \(/, "sum by (email, ");
    expect(problemsWith(dashboard).join("\n")).toContain("the label email");
  });

  it("fails on a label value the app never emits", () => {
    const dashboard = load();
    const target = dashboard.panels?.flatMap((panel) => panel.targets ?? []).find((query) => query.expr?.includes('outcome="failed"'));
    if (!target?.expr) throw new Error("no query for failed Jobs");
    target.expr = target.expr.replace('outcome="failed"', 'outcome="errored"');
    expect(problemsWith(dashboard).join("\n")).toContain('outcome="errored"');
  });

  it("fails on a hard-coded data source, which would stop it importing into another stack", () => {
    const dashboard = load();
    const panel = dashboard.panels?.[0];
    if (!panel) throw new Error("no panel");
    panel.datasource = { type: "prometheus", uid: "abc123" };
    expect(problemsWith(dashboard).join("\n")).toContain("doesn't use the data source variable");
  });

  it("fails when a metric the app defines is shown nowhere", () => {
    const dashboard = load();
    for (const panel of dashboard.panels ?? []) {
      panel.targets = (panel.targets ?? []).filter((target) => !target.expr?.includes("follower_runs_failed_total"));
    }
    expect(problemsWith(dashboard).join("\n")).toContain("no panel shows follower.runs.failed");
  });
});
