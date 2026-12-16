import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { WorkspaceShell } from "../components/WorkspaceShell";
import {
  aiApi,
  engineeringApi,
  engineeringReportApi,
  missionApi,
  projectApi,
  testingApi,
  type ArchitectureGraph,
  type EngineeringIssue,
  type EngineeringReport,
  type ImportManifest,
  type Mission,
  type Project,
  type ProjectTestingSummary
} from "../api/client";

const severityOrder = ["critical", "high", "medium", "low", "suggestion"] as const;

export function ProjectOverviewPage() {
  const { projectId = "" } = useParams();
  const [project, setProject] = useState<Project | null>(null);
  const [manifest, setManifest] = useState<ImportManifest | null>(null);
  const [graph, setGraph] = useState<ArchitectureGraph | null>(null);
  const [issues, setIssues] = useState<EngineeringIssue[]>([]);
  const [missions, setMissions] = useState<Mission[]>([]);
  const [reports, setReports] = useState<EngineeringReport[]>([]);
  const [testing, setTesting] = useState<ProjectTestingSummary | null>(null);
  const [healthLabel, setHealthLabel] = useState("Connecting");
  const [healthTone, setHealthTone] = useState<"online" | "degraded" | "offline" | "connecting">("connecting");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      projectApi.get(projectId),
      projectApi.manifest(projectId),
      projectApi.architectureGraph(projectId, { limit: 50 }),
      engineeringApi.listIssues(projectId),
      missionApi.list(projectId),
      engineeringReportApi.list(projectId, { page: 1, pageSize: 5 }),
      testingApi.summary(projectId),
      aiApi.health()
    ]).then(([projRes, manRes, graphRes, issRes, misRes, repRes, testRes, aiRes]) => {
      if (!active) return;
      if (projRes.status === "fulfilled") setProject(projRes.value);
      else setError("Could not load project details.");
      if (manRes.status === "fulfilled") setManifest(manRes.value.manifest);
      if (graphRes.status === "fulfilled") setGraph(graphRes.value);
      if (issRes.status === "fulfilled") setIssues(issRes.value);
      if (misRes.status === "fulfilled") setMissions(misRes.value);
      if (repRes.status === "fulfilled") setReports(repRes.value.reports);
      if (testRes.status === "fulfilled") setTesting(testRes.value);
      if (aiRes.status === "fulfilled") {
        const s = aiRes.value.healthState ?? aiRes.value.status;
        if (s === "online" || s === "healthy") {
          setHealthLabel("AI Online");
          setHealthTone("online");
        } else if (s === "offline" || s === "unavailable") {
          setHealthLabel("AI Offline");
          setHealthTone("offline");
        } else {
          setHealthLabel("AI Degraded");
          setHealthTone("degraded");
        }
      } else {
        setHealthLabel("AI Offline");
        setHealthTone("offline");
      }
      setLoading(false);
    });
    return () => { active = false; };
  }, [projectId]);

  const latestHealthReport = reports.find((r) => r.reportType === "project_health") ?? reports[0];
  const openIssues = issues.filter((i) => i.status === "open" || i.status === "accepted");
  const securityCount = openIssues.filter((i) => i.category === "security").length;
  const severityTotals = severityOrder.map((sev) => ({
    severity: sev,
    count: openIssues.filter((i) => i.severity === sev).length
  }));
  const maxSeverityCount = Math.max(1, ...severityTotals.map((s) => s.count));

  return (
    <WorkspaceShell
      projectId={projectId}
      projectName={project?.name}
      projectStatus={project?.indexingStatus}
      activeSection="overview"
      healthLabel={healthLabel}
      healthTone={healthTone}
    >
      <div className="nx-page-inner">
        <header className="nx-page-header">
          <div>
            <span className="card-overline">PROJECT INTELLIGENCE OVERVIEW</span>
            <h1>{project?.name ?? "Project Overview"}</h1>
            <p className="nx-subtitle">
              Real-time synthesis of indexed source files, security &amp; quality findings, test coverage signals, and architecture health.
            </p>
          </div>
          <div className="nx-header-actions">
            <Link className="nx-btn-secondary" to={`/projects/${encodeURIComponent(projectId)}/explorer`}>
              Explore Code
            </Link>
            <Link className="nx-btn-primary" to={`/projects/${encodeURIComponent(projectId)}/chat`}>
              Ask AI Assistant →
            </Link>
          </div>
        </header>

        {error && <div className="form-alert" role="alert">{error}</div>}

        {loading ? (
          <div className="nx-skeleton-grid">
            <div className="nx-skeleton-card" />
            <div className="nx-skeleton-card" />
            <div className="nx-skeleton-card" />
            <div className="nx-skeleton-card" />
          </div>
        ) : (
          <>
            <section className="nx-kpi-grid" aria-label="Project metrics">
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Health Score</span>
                <strong className="nx-kpi-value">
                  {latestHealthReport?.healthScore.status === "calculated"
                    ? `${latestHealthReport.healthScore.value}/100`
                    : "Insufficient data"}
                </strong>
                <span className="nx-kpi-meta">
                  {latestHealthReport ? `From ${latestHealthReport.reportType.replaceAll("_", " ")}` : "Run full analysis + report"}
                </span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Indexed Source</span>
                <strong className="nx-kpi-value">{manifest?.counts.indexedCount ?? 0}</strong>
                <span className="nx-kpi-meta">
                  {manifest ? `${manifest.counts.excludedCount} excluded · ${manifest.integrityStatus}` : "No active snapshot"}
                </span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Open Findings</span>
                <strong className="nx-kpi-value">{openIssues.length}</strong>
                <span className="nx-kpi-meta">{securityCount} security finding(s)</span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Test Discovery</span>
                <strong className="nx-kpi-value">
                  {testing?.indexed ? `${testing.coveredSourceCount}/${testing.sourceFilesCount}` : "—"}
                </strong>
                <span className="nx-kpi-meta">
                  {testing?.indexed ? `${testing.testFiles.length} test file(s) discovered` : "Index required"}
                </span>
              </div>
            </section>

            <div className="nx-two-col-grid">
              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>Severity Distribution</h2>
                  <Link to={`/projects/${encodeURIComponent(projectId)}/issues`}>View all findings →</Link>
                </div>
                {openIssues.length === 0 ? (
                  <p className="nx-empty-inline">No open findings recorded for this project yet.</p>
                ) : (
                  <div className="nx-bar-chart" role="img" aria-label="Open findings by severity">
                    {severityTotals.map((item) => (
                      <div className="nx-bar-row" key={item.severity}>
                        <span className="nx-bar-label">{item.severity}</span>
                        <div className="nx-bar-track">
                          <div
                            className={`nx-bar-fill nx-bar-${item.severity}`}
                            style={{ width: `${Math.round((item.count / maxSeverityCount) * 100)}%` }}
                          />
                        </div>
                        <strong className="nx-bar-count">{item.count}</strong>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>Architecture &amp; Stack</h2>
                  <Link to={`/projects/${encodeURIComponent(projectId)}/architecture`}>Open Graph →</Link>
                </div>
                {!graph || graph.totalNodes === 0 ? (
                  <p className="nx-empty-inline">No indexed architecture nodes available.</p>
                ) : (
                  <div className="nx-stack-details">
                    <div className="nx-kv-row">
                      <span>Frameworks</span>
                      <strong>{graph.summary?.detectedStack?.frameworks.join(", ") || "None detected"}</strong>
                    </div>
                    <div className="nx-kv-row">
                      <span>Languages</span>
                      <strong>{graph.summary?.detectedStack?.languages.join(", ") || "Unknown"}</strong>
                    </div>
                    <div className="nx-kv-row">
                      <span>API Endpoints / Calls</span>
                      <strong>{graph.summary?.apiEndpoints?.length ?? 0} endpoints · {graph.summary?.apiMappings?.length ?? 0} mapped</strong>
                    </div>
                    <div className="nx-kv-row">
                      <span>Database Models</span>
                      <strong>{graph.summary?.databaseModels?.length ?? 0} models</strong>
                    </div>
                    <div className="nx-kv-row">
                      <span>Entry Points</span>
                      <strong>{graph.summary?.entryPoints?.map((e) => e.filePath).slice(0, 3).join(", ") || "None detected"}</strong>
                    </div>
                    <div className="nx-kv-row">
                      <span>Disconnected Modules</span>
                      <strong>{graph.summary?.disconnectedNodes?.length ?? 0}</strong>
                    </div>
                  </div>
                )}
              </section>
            </div>

            <div className="nx-two-col-grid">
              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>Recent Missions</h2>
                  <Link to={`/projects/${encodeURIComponent(projectId)}/missions`}>Mission Center →</Link>
                </div>
                {missions.length === 0 ? (
                  <p className="nx-empty-inline">No missions have been executed on this project yet.</p>
                ) : (
                  <ul className="nx-compact-list">
                    {missions.slice(0, 5).map((m) => (
                      <li key={m.id}>
                        <div>
                          <strong>{m.goal}</strong>
                          <small>{m.status} · {m.findings.length} findings · {new Date(m.createdAt).toLocaleDateString()}</small>
                        </div>
                        <span className={`nx-pill nx-pill-${m.status.toLowerCase()}`}>{m.status}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>Quick Workflows</h2>
                </div>
                <div className="nx-quick-links">
                  <Link to={`/projects/${encodeURIComponent(projectId)}/testing`}>
                    <strong>Testing Engine</strong>
                    <span>Inspect {testing?.coverageGaps.length ?? 0} coverage gap(s) &amp; generate test suites</span>
                  </Link>
                  <Link to={`/projects/${encodeURIComponent(projectId)}/debug`}>
                    <strong>Log Debugger</strong>
                    <span>Parse stack traces &amp; map runtime errors to indexed source</span>
                  </Link>
                  <Link to={`/projects/${encodeURIComponent(projectId)}/github`}>
                    <strong>GitHub Intelligence</strong>
                    <span>{project?.repositoryUrl ? "Inspect branches, commits, PRs & incremental sync" : "Requires a GitHub URL on project"}</span>
                  </Link>
                  <Link to={`/projects/${encodeURIComponent(projectId)}/fixes`}>
                    <strong>Fix Proposals</strong>
                    <span>Review diffs, export git patches &amp; inspect audit trail</span>
                  </Link>
                </div>
              </section>
            </div>
          </>
        )}
      </div>
    </WorkspaceShell>
  );
}
