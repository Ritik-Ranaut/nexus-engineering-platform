import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { WorkspaceShell } from "../components/WorkspaceShell";
import {
  ApiError,
  githubApi,
  projectApi,
  type GitHubComparison,
  type GitHubInsights,
  type Project
} from "../api/client";
import { useToastStore } from "../state/toast.store";

export function GitHubIntelligencePage() {
  const { projectId = "" } = useParams();
  const pushToast = useToastStore((s) => s.push);
  const [project, setProject] = useState<Project | null>(null);
  const [insights, setInsights] = useState<GitHubInsights | null>(null);
  const [selectedBranch, setSelectedBranch] = useState<string>("");
  const [comparison, setComparison] = useState<GitHubComparison | null>(null);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadInsights = useCallback(async (branch?: string) => {
    setLoading(true);
    try {
      const [proj, data] = await Promise.all([
        projectApi.get(projectId),
        githubApi.insights(projectId, branch)
      ]);
      setProject(proj);
      setInsights(data);
      setSelectedBranch(data.repository.activeBranch);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load GitHub intelligence");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadInsights();
  }, [loadInsights]);

  const inspectCommit = async (sha: string) => {
    setSelectedSha(sha);
    try {
      const result = await githubApi.compare(projectId, { commitSha: sha });
      setComparison(result);
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Commit inspection failed",
        message: err instanceof Error ? err.message : "Could not load commit diff"
      });
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      const result = await githubApi.sync(projectId, selectedBranch || undefined);
      if (result.upToDate) {
        pushToast({ kind: "info", title: "Already up to date", message: `Commit ${result.commitSha.slice(0, 7)} matches active index.` });
      } else {
        pushToast({
          kind: "success",
          title: "Incremental sync started",
          message: `Re-indexed ${result.changedCount} changed file(s) in generation ${result.generation}.`
        });
        await loadInsights(selectedBranch || undefined);
      }
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Sync failed",
        message: err instanceof ApiError ? err.message : "Could not sync repository"
      });
    } finally {
      setSyncing(false);
    }
  };

  return (
    <WorkspaceShell
      projectId={projectId}
      projectName={project?.name}
      projectStatus={project?.indexingStatus}
      activeSection="github"
    >
      <div className="nx-page-inner">
        <header className="nx-page-header">
          <div>
            <span className="card-overline">GITHUB INTELLIGENCE</span>
            <h1>Branches, Commits &amp; Impact Analysis</h1>
            <p className="nx-subtitle">
              Inspect live GitHub repository activity, detect regression blast radius from changed files, and trigger incremental re-indexing.
            </p>
          </div>
          {insights && (
            <div className="nx-header-actions">
              <select
                className="nx-select"
                value={selectedBranch}
                onChange={(e) => {
                  setSelectedBranch(e.target.value);
                  void loadInsights(e.target.value);
                }}
                aria-label="Select GitHub branch"
              >
                {insights.branches.map((b) => (
                  <option key={b.name} value={b.name}>{b.name}</option>
                ))}
              </select>
              <button
                type="button"
                className="nx-btn-primary"
                disabled={syncing}
                onClick={() => void handleSync()}
              >
                {syncing ? "Syncing…" : "Incremental Sync"}
              </button>
            </div>
          )}
        </header>

        {error && <div className="form-alert" role="alert">{error}</div>}

        {loading ? (
          <div className="project-empty"><span className="loading-orbit" /><span>Querying GitHub metadata…</span></div>
        ) : !insights ? (
          <div className="issues-empty">
            <span className="empty-mark">⎇</span>
            <h2>GitHub repository URL not linked</h2>
            <p>This project was created from local files or a ZIP archive. Add a public GitHub URL in Workspace to inspect branches and commits.</p>
          </div>
        ) : (
          <>
            <section className="nx-kpi-grid">
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Repository</span>
                <strong className="nx-kpi-value">{insights.repository.owner}/{insights.repository.name}</strong>
                <span className="nx-kpi-meta">{insights.repository.stars} stars · {insights.repository.openIssuesCount} open issues</span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Sync Status</span>
                <strong className="nx-kpi-value">{insights.sync.status.replaceAll("_", " ")}</strong>
                <span className="nx-kpi-meta">
                  Indexed: {insights.sync.indexedCommitSha?.slice(0, 7) ?? "—"} · Head: {insights.sync.latestCommitSha?.slice(0, 7) ?? "—"}
                </span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Branches</span>
                <strong className="nx-kpi-value">{insights.branches.length}</strong>
                <span className="nx-kpi-meta">Default: {insights.repository.defaultBranch}</span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Open Pull Requests</span>
                <strong className="nx-kpi-value">{insights.pullRequests.length}</strong>
                <span className="nx-kpi-meta">Branch: {insights.repository.activeBranch}</span>
              </div>
            </section>

            <div className="nx-two-col-grid">
              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>Recent Commits ({insights.commits.length})</h2>
                </div>
                <ul className="nx-compact-list">
                  {insights.commits.map((c) => (
                    <li key={c.sha} className={selectedSha === c.sha ? "nx-list-active" : ""}>
                      <div>
                        <strong>{c.message}</strong>
                        <small>{c.sha.slice(0, 7)} · {c.author} {c.date ? `· ${new Date(c.date).toLocaleString()}` : ""}</small>
                      </div>
                      <button
                        type="button"
                        className="nx-btn-secondary nx-btn-sm"
                        onClick={() => void inspectCommit(c.sha)}
                      >
                        Impact
                      </button>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>{comparison ? "Commit Impact Analysis" : "Open Pull Requests"}</h2>
                </div>
                {comparison ? (
                  <div className="nx-stack-details">
                    <p><strong>{comparison.summary}</strong></p>
                    <span className="card-overline">CHANGED FILES ({comparison.changedFiles.length})</span>
                    <ul className="nx-compact-list">
                      {comparison.changedFiles.map((f) => (
                        <li key={f.filename}>
                          <Link to={`/projects/${encodeURIComponent(projectId)}/explorer?file=${encodeURIComponent(f.filename)}`}>
                            <code>{f.filename}</code>
                          </Link>
                          <small>{f.status} · +{f.additions} / -{f.deletions}</small>
                        </li>
                      ))}
                    </ul>
                    <span className="card-overline">IMPACTED DEPENDENTS ({comparison.impactedDependents.length})</span>
                    {comparison.impactedDependents.length === 0 ? (
                      <p className="nx-empty-inline">No indexed local modules directly import the changed files.</p>
                    ) : (
                      <ul className="nx-compact-list">
                        {comparison.impactedDependents.map((dep) => (
                          <li key={dep}><code>{dep}</code></li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : insights.pullRequests.length === 0 ? (
                  <p className="nx-empty-inline">No open pull requests. Select a commit on the left to inspect its changed files and dependent modules.</p>
                ) : (
                  <ul className="nx-compact-list">
                    {insights.pullRequests.map((pr) => (
                      <li key={pr.number}>
                        <div>
                          <a href={pr.url} target="_blank" rel="noreferrer"><strong>#{pr.number} {pr.title}</strong></a>
                          <small>{pr.author} · {pr.headBranch} → {pr.baseBranch}</small>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </>
        )}
      </div>
    </WorkspaceShell>
  );
}
