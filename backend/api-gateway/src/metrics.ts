import type { Request, Response, NextFunction } from "express";

export const PROMETHEUS_CONTENT_TYPE =
  "text/plain; version=0.0.4; charset=utf-8";

const DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

const KNOWN_METRIC_PREFIXES = [
  "/api/v1/auth",
  "/api/v1/users",
  "/api/v1/alerts",
  "/api/v1/gis",
  "/api/v1/media",
  "/api/v1/notifications",
  "/api/v1/ai",
  "/socket.io",
  "/health",
  "/metrics",
] as const;

export function normalizeMetricRoute(rawUrl: string): string {
  const pathOnly = String(rawUrl || "").split("?")[0];
  for (const prefix of KNOWN_METRIC_PREFIXES) {
    if (pathOnly === prefix || pathOnly.startsWith(`${prefix}/`)) {
      return prefix;
    }
  }
  return "other";
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels).map(
    ([k, v]) => `${k}="${escapeLabelValue(v)}"`,
  );
  return `{${entries.join(",")}}`;
}

interface DurationEntry {
  method: string;
  route: string;
  buckets: number[];
  sum: number;
  count: number;
}

export function createGatewayMetrics() {
  let inFlightRequests = 0;
  const requestCounts = new Map<string, number>();
  const requestDurations = new Map<string, DurationEntry>();

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const rawUrl = req.originalUrl || req.url || "/";
    const route = normalizeMetricRoute(rawUrl);
    if (route === "/metrics") {
      return next();
    }

    const method = (req.method || "GET").toUpperCase();
    const startNs = process.hrtime.bigint();
    inFlightRequests += 1;

    let settled = false;
    const finalize = () => {
      if (settled) return;
      settled = true;
      inFlightRequests = Math.max(0, inFlightRequests - 1);

      const elapsedSeconds =
        Number(process.hrtime.bigint() - startNs) / 1_000_000_000;
      const status = String(res.statusCode || 200);

      const countKey = `${method}\0${route}\0${status}`;
      requestCounts.set(countKey, (requestCounts.get(countKey) ?? 0) + 1);

      const durKey = `${method}\0${route}`;
      let entry = requestDurations.get(durKey);
      if (!entry) {
        entry = {
          method,
          route,
          buckets: new Array<number>(DURATION_BUCKETS.length).fill(0),
          sum: 0,
          count: 0,
        };
        requestDurations.set(durKey, entry);
      }
      entry.sum += elapsedSeconds;
      entry.count += 1;
      for (let i = 0; i < DURATION_BUCKETS.length; i += 1) {
        if (elapsedSeconds <= DURATION_BUCKETS[i]) {
          entry.buckets[i] += 1;
        }
      }
    };

    res.once("finish", finalize);
    res.once("close", finalize);
    next();
  };

  const renderMetrics = (): string => {
    const mem = process.memoryUsage();
    const lines: string[] = [
      "# HELP process_uptime_seconds Process uptime in seconds.",
      "# TYPE process_uptime_seconds gauge",
      `process_uptime_seconds ${process.uptime().toFixed(6)}`,
      "# HELP process_resident_memory_bytes Resident memory size in bytes.",
      "# TYPE process_resident_memory_bytes gauge",
      `process_resident_memory_bytes ${mem.rss}`,
      "# HELP nodejs_heap_size_used_bytes Node.js used heap size in bytes.",
      "# TYPE nodejs_heap_size_used_bytes gauge",
      `nodejs_heap_size_used_bytes ${mem.heapUsed}`,
      "# HELP nodejs_heap_size_total_bytes Node.js total heap size in bytes.",
      "# TYPE nodejs_heap_size_total_bytes gauge",
      `nodejs_heap_size_total_bytes ${mem.heapTotal}`,
      "# HELP ecoalert_gateway_in_flight_requests Current number of in-flight HTTP requests.",
      "# TYPE ecoalert_gateway_in_flight_requests gauge",
      `ecoalert_gateway_in_flight_requests ${inFlightRequests}`,
      "# HELP http_requests_total Total number of HTTP requests handled by api-gateway.",
      "# TYPE http_requests_total counter",
    ];

    for (const [key, count] of requestCounts.entries()) {
      const [method, route, status] = key.split("\0");
      lines.push(
        `http_requests_total${formatLabels({ method, route, status })} ${count}`,
      );
    }

    lines.push(
      "# HELP http_request_duration_seconds HTTP request duration in seconds.",
      "# TYPE http_request_duration_seconds histogram",
    );

    for (const entry of requestDurations.values()) {
      for (let i = 0; i < DURATION_BUCKETS.length; i += 1) {
        lines.push(
          `http_request_duration_seconds_bucket${formatLabels({
            method: entry.method,
            route: entry.route,
            le: String(DURATION_BUCKETS[i]),
          })} ${entry.buckets[i]}`,
        );
      }
      lines.push(
        `http_request_duration_seconds_bucket${formatLabels({
          method: entry.method,
          route: entry.route,
          le: "+Inf",
        })} ${entry.count}`,
      );
      lines.push(
        `http_request_duration_seconds_sum${formatLabels({
          method: entry.method,
          route: entry.route,
        })} ${entry.sum.toFixed(6)}`,
      );
      lines.push(
        `http_request_duration_seconds_count${formatLabels({
          method: entry.method,
          route: entry.route,
        })} ${entry.count}`,
      );
    }

    return `${lines.join("\n")}\n`;
  };

  const reset = () => {
    inFlightRequests = 0;
    requestCounts.clear();
    requestDurations.clear();
  };

  return { middleware, renderMetrics, reset };
}

export const gatewayMetrics = createGatewayMetrics();
