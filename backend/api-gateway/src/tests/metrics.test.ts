import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import {
  createGatewayMetrics,
  normalizeMetricRoute,
  PROMETHEUS_CONTENT_TYPE,
} from "../metrics";

test("normalizeMetricRoute bounds cardinality across API prefixes and dynamic IDs", () => {
  assert.equal(
    normalizeMetricRoute("/api/v1/alerts/6a72223344af80dc52452d63?foo=bar"),
    "/api/v1/alerts",
  );
  assert.equal(
    normalizeMetricRoute("/api/v1/gis/service-areas/123"),
    "/api/v1/gis",
  );
  assert.equal(
    normalizeMetricRoute("/socket.io/?EIO=4&transport=polling"),
    "/socket.io",
  );
  assert.equal(normalizeMetricRoute("/health"), "/health");
  assert.equal(normalizeMetricRoute("/metrics"), "/metrics");
  assert.equal(normalizeMetricRoute("/unknown/path/123"), "other");
});

test("createGatewayMetrics records requests and renders valid Prometheus exposition format", async () => {
  const metrics = createGatewayMetrics();
  const app = express();
  app.use(metrics.middleware);

  app.get("/api/v1/alerts/:id", (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.post("/api/v1/users/:id", (_req, res) => {
    res.status(400).json({ ok: false });
  });
  app.get("/metrics", (_req, res) => {
    res.setHeader("Content-Type", PROMETHEUS_CONTENT_TYPE);
    res.status(200).send(metrics.renderMetrics());
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const r1 = await fetch(`${base}/api/v1/alerts/123`);
    assert.equal(r1.status, 200);

    const r2 = await fetch(`${base}/api/v1/users/456`, { method: "POST" });
    assert.equal(r2.status, 400);

    const metricsRes = await fetch(`${base}/metrics`);
    assert.equal(metricsRes.status, 200);
    const contentType = metricsRes.headers.get("content-type") || "";
    assert.match(contentType, /^text\/plain;/);
    assert.match(contentType, /version=0\.0\.4/);
    assert.match(contentType, /charset=utf-8/i);

    const body = await metricsRes.text();
    assert.match(body, /# TYPE process_uptime_seconds gauge/);
    assert.match(body, /# TYPE process_resident_memory_bytes gauge/);
    assert.match(body, /# TYPE ecoalert_gateway_in_flight_requests gauge/);
    assert.match(body, /ecoalert_gateway_in_flight_requests 0/);
    assert.match(
      body,
      /http_requests_total\{method="GET",route="\/api\/v1\/alerts",status="200"\} 1/,
    );
    assert.match(
      body,
      /http_requests_total\{method="POST",route="\/api\/v1\/users",status="400"\} 1/,
    );
    assert.match(
      body,
      /http_request_duration_seconds_bucket\{method="GET",route="\/api\/v1\/alerts",le="\+Inf"\} 1/,
    );
    assert.match(
      body,
      /http_request_duration_seconds_count\{method="POST",route="\/api\/v1\/users"\} 1/,
    );
    assert.doesNotMatch(body, /route="\/metrics"/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
