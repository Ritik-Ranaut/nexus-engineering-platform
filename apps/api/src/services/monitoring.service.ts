import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { redactSecrets } from "../utils/repository-input.js";

export interface RequestMetricEntry {
  requestId: string;
  timestamp: string;
  method: string;
  route: string;
  statusCode: number;
  latencyMs: number;
  errorCode?: string;
}

export interface RuntimeErrorEvent {
  eventId: string;
  requestId?: string;
  timestamp: string;
  service: "api" | "web" | "mongodb" | "ai" | "socketio" | "import" | "mission";
  severity: "critical" | "high" | "medium" | "low";
  route?: string;
  statusCode?: number;
  errorCode?: string;
  message: string;
  stackSummary?: string;
}

const MAX_REQUEST_HISTORY = 500;
const MAX_ERROR_HISTORY = 200;

const requestHistory: RequestMetricEntry[] = [];
const errorHistory: RuntimeErrorEvent[] = [];
const errorFrequencyByKey = new Map<string, number>();
let activeSocketConnections = 0;

const sanitizeMessage = (input: string) =>
  redactSecrets(input)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/nexus_token=[^;\s]+/gi, "nexus_token=[REDACTED]")
    .slice(0, 600);

export const setActiveSocketConnections = (count: number) => {
  activeSocketConnections = Math.max(0, count);
};

export const incrementSocketConnections = (delta: number) => {
  activeSocketConnections = Math.max(0, activeSocketConnections + delta);
};

export const getActiveSocketConnections = () => activeSocketConnections;

export const recordRuntimeError = (event: Omit<RuntimeErrorEvent, "eventId" | "timestamp"> & { timestamp?: string }) => {
  const safeMessage = sanitizeMessage(event.message);
  const safeStack = event.stackSummary ? sanitizeMessage(event.stackSummary).slice(0, 800) : undefined;
  const entry: RuntimeErrorEvent = {
    eventId: randomUUID(),
    timestamp: event.timestamp ?? new Date().toISOString(),
    service: event.service,
    severity: event.severity,
    ...(event.requestId ? { requestId: event.requestId } : {}),
    ...(event.route ? { route: event.route.slice(0, 200) } : {}),
    ...(event.statusCode !== undefined ? { statusCode: event.statusCode } : {}),
    ...(event.errorCode ? { errorCode: event.errorCode.slice(0, 80) } : {}),
    message: safeMessage,
    ...(safeStack ? { stackSummary: safeStack } : {})
  };
  errorHistory.unshift(entry);
  if (errorHistory.length > MAX_ERROR_HISTORY) {
    errorHistory.length = MAX_ERROR_HISTORY;
  }
  const freqKey = `${entry.service}:${entry.errorCode ?? entry.statusCode ?? "ERR"}:${entry.route ?? "global"}`;
  errorFrequencyByKey.set(freqKey, (errorFrequencyByKey.get(freqKey) ?? 0) + 1);
  return entry;
};

export const requestMonitoringMiddleware: RequestHandler = (request, response, next) => {
  const requestId = request.header("x-request-id")?.slice(0, 64) || randomUUID();
  request.requestId = requestId;
  response.setHeader("X-Request-Id", requestId);
  const startedAt = process.hrtime.bigint();

  response.on("finish", () => {
    const elapsedNs = Number(process.hrtime.bigint() - startedAt);
    const latencyMs = Math.max(0, Math.round(elapsedNs / 1_000_000));
    const routePath = request.baseUrl
      ? `${request.baseUrl}${request.route?.path ?? ""}`
      : request.path;
    const entry: RequestMetricEntry = {
      requestId,
      timestamp: new Date().toISOString(),
      method: request.method,
      route: routePath.slice(0, 200),
      statusCode: response.statusCode,
      latencyMs
    };
    requestHistory.unshift(entry);
    if (requestHistory.length > MAX_REQUEST_HISTORY) {
      requestHistory.length = MAX_REQUEST_HISTORY;
    }
    if (response.statusCode >= 500 && !response.locals.errorRecorded) {
      recordRuntimeError({
        requestId,
        service: "api",
        severity: "high",
        route: entry.route,
        statusCode: response.statusCode,
        errorCode: `HTTP_${response.statusCode}`,
        message: `${request.method} ${entry.route} responded with ${response.statusCode}`
      });
    }
  });

  next();
};

export const getMonitoringOverview = () => {
  const totalRequests = requestHistory.length;
  const latencies = requestHistory.map((r) => r.latencyMs).sort((a, b) => a - b);
  const avgLatencyMs = totalRequests > 0
    ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / totalRequests)
    : 0;
  const p95LatencyMs = totalRequests > 0
    ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0
    : 0;
  const maxLatencyMs = totalRequests > 0 ? latencies[latencies.length - 1] ?? 0 : 0;

  const statusBuckets = {
    "2xx": requestHistory.filter((r) => r.statusCode >= 200 && r.statusCode < 300).length,
    "4xx": requestHistory.filter((r) => r.statusCode >= 400 && r.statusCode < 500).length,
    "5xx": requestHistory.filter((r) => r.statusCode >= 500).length
  };

  const errorFrequencies = [...errorFrequencyByKey.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  return {
    capturedAt: new Date().toISOString(),
    windowSize: MAX_REQUEST_HISTORY,
    requests: {
      totalObserved: totalRequests,
      avgLatencyMs,
      p95LatencyMs,
      maxLatencyMs,
      statusBuckets,
      recent: requestHistory.slice(0, 25)
    },
    sockets: {
      activeConnections: activeSocketConnections
    },
    errors: {
      totalRecorded: errorHistory.length,
      frequencies: errorFrequencies,
      recent: errorHistory.slice(0, 40)
    }
  };
};

export const clearMonitoringForTest = () => {
  requestHistory.length = 0;
  errorHistory.length = 0;
  errorFrequencyByKey.clear();
  activeSocketConnections = 0;
};
