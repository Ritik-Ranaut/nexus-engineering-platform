import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useParams } from "react-router-dom";
import { WorkspaceShell } from "../components/WorkspaceShell";
import {
  aiApi,
  ApiError,
  debugApi,
  monitoringApi,
  projectApi,
  type LogAnalysisResult,
  type MonitoringOverview,
  type Project,
  type SystemHealth
} from "../api/client";

export function MonitoringDebugPage({ mode }: { mode: "monitoring" | "debug" }) {
  const { projectId } = useParams();
  const [project, setProject] = useState<Project | null>(null);
  const [health, setHealth] = useState<SystemHealth | null>(null);
  const [overview, setOverview] = useState<MonitoringOverview | null>(null);
  const [logs, setLogs] = useState("");
  const [analysis, setAnalysis] = useState<LogAnalysisResult | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadMonitoring = useCallback(async () => {
    try {
      const [sysHealth, monOverview, proj] = await Promise.all([
        aiApi.systemHealth().catch(() => null),
        monitoringApi.overview(),
        projectId ? projectApi.get(projectId) : Promise.resolve(null)
      ]);
      setHealth(sysHealth);
      setOverview(monOverview);
      if (proj) setProject(proj);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load runtime monitoring");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadMonitoring();
  }, [loadMonitoring]);

  const handleAnalyzeLogs = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || logs.trim().length < 5) return;
    setAnalyzing(true);
    setError(null);
    try {
      const result = await debugApi.analyzeLogs(projectId, logs);
      setAnalysis(result);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Log analysis failed");
    } finally {
      setAnalyzing(false);
    }
  };

  return (
    <WorkspaceShell
      projectId={projectId}
      projectName={project?.name}
      projectStatus={project?.indexingStatus}
      activeSection={mode === "debug" ? "debug" : undefined}
      healthLabel={health ? `System ${health.healthState ?? health.status}` : undefined}
      healthTone={health?.status === "ok" ? "online" : health?.status === "unavailable" ? "offline" : "degraded"}
    >
      <div className="nx-page-inner">
        <header className="nx-page-header">
          <div>
            <span className="card-overline">{mode === "debug" ? "RUNTIME DEBUGGER" : "OBSERVABILITY & DIAGNOSTICS"}</span>
            <h1>{mode === "debug" ? "Log & Stack-Trace Debugger" : "Service Health & Runtime Monitoring"}</h1>
            <p className="nx-subtitle">
              {mode === "debug"
                ? "Paste application logs or stack traces to group errors, trace affected project modules, and diagnose root causes."
                : "Inspect live API latency, error frequency, MongoDB/Ollama/Socket.IO status, AI usage, and background jobs."}
            </p>
          </div>
          <button type="button" className="nx-btn-secondary" onClick={() => void loadMonitoring()}>
            Refresh telemetry
          </button>
        </header>

        {error && <div className="form-alert" role="alert">{error}</div>}

        {mode === "debug" && projectId && (
          <section className="nx-panel nx-spacer-bottom">
            <div className="nx-panel-header">
              <h2>Analyze Runtime Logs</h2>
            </div>
            <form className="nx-debug-form" onSubmit={(e) => void handleAnalyzeLogs(e)}>
              <textarea
                value={logs}
                onChange={(e) => setLogs(e.target.value)}
                rows={7}
                maxLength={80_000}
                placeholder="Paste Node/Express, React, Python, or MongoDB logs and stack traces here (secrets are redacted automatically)…"
                aria-label="Runtime logs to analyze"
              />
              <div className="nx-form-row">
                <button type="submit" className="nx-btn-primary" disabled={analyzing || logs.trim().length < 5}>
                  {analyzing ? "Analyzing logs…" : "Parse & Diagnose Logs →"}
                </button>
              </div>
            </form>

            {analysis && (
              <div className="nx-debug-results">
                <div className="nx-kpi-grid">
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">Lines Scanned</span>
                    <strong className="nx-kpi-value">{analysis.totalLines}</strong>
                  </div>
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">Error Groups</span>
                    <strong className="nx-kpi-value">{analysis.errorGroupCount}</strong>
                  </div>
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">Matched Project Files</span>
                    <strong className="nx-kpi-value">{analysis.matchedFiles.length}</strong>
                  </div>
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">Diagnosis Mode</span>
                    <strong className="nx-kpi-value">{analysis.aiStatus === "generated" ? "AI + Static" : "Deterministic"}</strong>
                  </div>
                </div>
                <div className="nx-panel">
                  <h3>Root Cause Summary</h3>
                  <p>{analysis.diagnosis.summary}</p>
                  <p><strong>Probable cause:</strong> {analysis.diagnosis.probableRootCause}</p>
                  {analysis.diagnosis.recommendedFixes.length > 0 && (
                    <ul>
                      {analysis.diagnosis.recommendedFixes.map((fix, i) => <li key={i}>{fix}</li>)}
                    </ul>
                  )}
                </div>
                {analysis.groups.length > 0 && (
                  <div className="nx-panel">
                    <h3>Grouped Errors</h3>
                    <ul className="nx-compact-list">
                      {analysis.groups.map((g, idx) => (
                        <li key={idx}>
                          <div>
                            <strong>{g.signature}</strong>
                            <small>{g.count}x · Codes: {g.errorCodes.join(", ") || "none"} · Files: {g.referencedFiles.map((f) => `${f.filePath}${f.line ? `:${f.line}` : ""}`).join(", ") || "none"}</small>
                          </div>
                          <span className={`nx-pill nx-pill-${g.severity}`}>{g.severity}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {loading ? (
          <div className="project-empty"><span className="loading-orbit" /><span>Loading runtime telemetry…</span></div>
        ) : (
          <>
            {health && (
              <section className="nx-panel nx-spacer-bottom">
                <div className="nx-panel-header"><h2>Service Health Matrix</h2></div>
                <div className="nx-service-grid">
                  {Object.entries(health.services).map(([name, svc]) => (
                    <div className="nx-service-card" key={name}>
                      <span className="nx-kpi-label">{name}</span>
                      <strong className={`nx-svc-status nx-svc-${svc.status}`}>{svc.status.toUpperCase()}</strong>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {overview && (
              <>
                <section className="nx-kpi-grid">
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">Observed Requests</span>
                    <strong className="nx-kpi-value">{overview.requests.totalObserved}</strong>
                    <span className="nx-kpi-meta">2xx: {overview.requests.statusBuckets["2xx"]} · 4xx: {overview.requests.statusBuckets["4xx"]} · 5xx: {overview.requests.statusBuckets["5xx"]}</span>
                  </div>
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">API Latency</span>
                    <strong className="nx-kpi-value">{overview.requests.avgLatencyMs} ms</strong>
                    <span className="nx-kpi-meta">p95: {overview.requests.p95LatencyMs} ms · max: {overview.requests.maxLatencyMs} ms</span>
                  </div>
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">Active Sockets</span>
                    <strong className="nx-kpi-value">{overview.sockets.activeConnections}</strong>
                    <span className="nx-kpi-meta">Authenticated Socket.IO clients</span>
                  </div>
                  <div className="nx-kpi-card">
                    <span className="nx-kpi-label">Recorded Errors</span>
                    <strong className="nx-kpi-value">{overview.errors.totalRecorded}</strong>
                    <span className="nx-kpi-meta">{overview.aiUsage.failedRecent} failed AI calls (recent {overview.aiUsage.totalRecent})</span>
                  </div>
                </section>

                <div className="nx-two-col-grid">
                  <section className="nx-panel">
                    <div className="nx-panel-header"><h2>Recent Runtime Errors</h2></div>
                    {overview.errors.recent.length === 0 ? (
                      <p className="nx-empty-inline">No runtime errors recorded in the active window.</p>
                    ) : (
                      <ul className="nx-compact-list">
                        {overview.errors.recent.slice(0, 12).map((err) => (
                          <li key={err.eventId}>
                            <div>
                              <strong>[{err.service}] {err.message}</strong>
                              <small>{err.route ?? "global"} · {err.errorCode ?? err.statusCode ?? "ERR"} · {new Date(err.timestamp).toLocaleTimeString()}</small>
                            </div>
                            <span className={`nx-pill nx-pill-${err.severity}`}>{err.severity}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>

                  <section className="nx-panel">
                    <div className="nx-panel-header"><h2>Recent API Requests</h2></div>
                    {overview.requests.recent.length === 0 ? (
                      <p className="nx-empty-inline">No API requests recorded yet.</p>
                    ) : (
                      <ul className="nx-compact-list">
                        {overview.requests.recent.slice(0, 12).map((req) => (
                          <li key={req.requestId}>
                            <div>
                              <code>{req.method} {req.route}</code>
                              <small>{req.latencyMs} ms · {new Date(req.timestamp).toLocaleTimeString()}</small>
                            </div>
                            <span className={`nx-pill ${req.statusCode >= 500 ? "nx-pill-critical" : req.statusCode >= 400 ? "nx-pill-medium" : "nx-pill-low"}`}>
                              {req.statusCode}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </WorkspaceShell>
  );
}
