import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { WorkspaceShell } from "../components/WorkspaceShell";
import {
  ApiError,
  projectApi,
  testingApi,
  type GeneratedTestSuite,
  type Project,
  type ProjectTestingSummary
} from "../api/client";
import { useToastStore } from "../state/toast.store";

export function TestingEnginePage() {
  const { projectId = "" } = useParams();
  const pushToast = useToastStore((s) => s.push);
  const [project, setProject] = useState<Project | null>(null);
  const [summary, setSummary] = useState<ProjectTestingSummary | null>(null);
  const [generated, setGenerated] = useState<GeneratedTestSuite | null>(null);
  const [generatingFile, setGeneratingFile] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([projectApi.get(projectId), testingApi.summary(projectId)])
      .then(([proj, sum]) => {
        if (!active) return;
        setProject(proj);
        setSummary(sum);
        setError(null);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : "Could not load testing summary");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId]);

  const handleGenerate = async (filePath: string) => {
    setGeneratingFile(filePath);
    setError(null);
    try {
      const suite = await testingApi.generate(projectId, filePath);
      setGenerated(suite);
      pushToast({ kind: "success", title: "Test suite drafted", message: `${suite.testFilePath} ready for review (not executed).` });
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "Test generation failed";
      setError(msg);
      pushToast({ kind: "error", title: "Test generation failed", message: msg });
    } finally {
      setGeneratingFile(null);
    }
  };

  return (
    <WorkspaceShell
      projectId={projectId}
      projectName={project?.name}
      projectStatus={project?.indexingStatus}
      activeSection="testing"
    >
      <div className="nx-page-inner">
        <header className="nx-page-header">
          <div>
            <span className="card-overline">INTELLIGENT TESTING ENGINE</span>
            <h1>Test Discovery &amp; Coverage Gaps</h1>
            <p className="nx-subtitle">
              Discover existing test suites, identify untested high-priority modules, and draft test cases for human review.
            </p>
          </div>
        </header>

        {error && <div className="form-alert" role="alert">{error}</div>}

        {loading ? (
          <div className="project-empty"><span className="loading-orbit" /><span>Inspecting indexed test files…</span></div>
        ) : !summary?.indexed ? (
          <div className="issues-empty"><span className="empty-mark">✓</span><h2>Index project files first</h2><p>Testing discovery requires an active indexed project snapshot.</p></div>
        ) : (
          <>
            <div className="nx-notice-banner">{summary.executionPolicy}</div>

            <section className="nx-kpi-grid">
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Test Files Found</span>
                <strong className="nx-kpi-value">{summary.testFiles.length}</strong>
                <span className="nx-kpi-meta">{summary.frameworks.join(", ") || "No framework manifest detected"}</span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Source Modules Matched</span>
                <strong className="nx-kpi-value">{summary.coveredSourceCount} / {summary.sourceFilesCount}</strong>
                <span className="nx-kpi-meta">Matched by test filename or import</span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Coverage Gaps</span>
                <strong className="nx-kpi-value">{summary.coverageGaps.length}</strong>
                <span className="nx-kpi-meta">Prioritized by module criticality</span>
              </div>
              <div className="nx-kpi-card">
                <span className="nx-kpi-label">Verification Runs</span>
                <strong className="nx-kpi-value">{summary.verificationRuns.length}</strong>
                <span className="nx-kpi-meta">Sandbox execution history</span>
              </div>
            </section>

            <div className="nx-two-col-grid">
              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>Untested Modules ({summary.coverageGaps.length})</h2>
                </div>
                {summary.coverageGaps.length === 0 ? (
                  <p className="nx-empty-inline">All categorized source modules have a matching test file.</p>
                ) : (
                  <div className="nx-table-scroll">
                    <table className="nx-table">
                      <thead>
                        <tr>
                          <th>Module</th>
                          <th>Layer</th>
                          <th>Priority</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {summary.coverageGaps.map((gap) => (
                          <tr key={gap.filePath}>
                            <td><code>{gap.filePath}</code><small className="nx-table-sub">{gap.lineCount} lines · {gap.symbolCount} symbols</small></td>
                            <td>{gap.category}</td>
                            <td><span className={`nx-pill nx-pill-${gap.priority}`}>{gap.priority}</span></td>
                            <td>
                              <button
                                type="button"
                                className="nx-btn-secondary nx-btn-sm"
                                disabled={generatingFile !== null}
                                onClick={() => void handleGenerate(gap.filePath)}
                              >
                                {generatingFile === gap.filePath ? "Drafting…" : "Draft tests"}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="nx-panel">
                <div className="nx-panel-header">
                  <h2>{generated ? `Drafted: ${generated.testFilePath}` : "Discovered Test Files"}</h2>
                  {generated && (
                    <button
                      type="button"
                      className="nx-btn-secondary nx-btn-sm"
                      onClick={() => void navigator.clipboard.writeText(generated.testCode).then(() =>
                        pushToast({ kind: "info", title: "Copied test code to clipboard" })
                      )}
                    >
                      Copy code
                    </button>
                  )}
                </div>
                {generated ? (
                  <div className="nx-generated-test">
                    <div className="nx-kv-row">
                      <span>Target</span>
                      <code>{generated.targetFile}</code>
                    </div>
                    <div className="nx-kv-row">
                      <span>Framework · Status</span>
                      <strong>{generated.framework} · Not executed</strong>
                    </div>
                    <p className="nx-subtitle">{generated.rationale}</p>
                    <pre className="nx-code-block"><code>{generated.testCode}</code></pre>
                  </div>
                ) : summary.testFiles.length === 0 ? (
                  <p className="nx-empty-inline">No automated test files were discovered in this repository.</p>
                ) : (
                  <ul className="nx-compact-list">
                    {summary.testFiles.map((tf) => (
                      <li key={tf.filePath}>
                        <div>
                          <code>{tf.filePath}</code>
                          <small>{tf.language} · {tf.lineCount} lines</small>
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
