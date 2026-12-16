import { useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAuthStore } from "../state/auth.store";
import { projectNavItems, type ProjectNavSection } from "./ProjectNav";

interface WorkspaceShellProps {
  projectId?: string;
  projectName?: string;
  projectStatus?: string;
  activeSection?: ProjectNavSection;
  healthLabel?: string;
  healthTone?: "online" | "degraded" | "offline" | "connecting";
  children: ReactNode;
}

export function WorkspaceShell({
  projectId,
  projectName,
  projectStatus,
  activeSection,
  healthLabel,
  healthTone = "connecting",
  children
}: WorkspaceShellProps) {
  const { user, logout, loading: authLoading } = useAuthStore();
  const location = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const isMonitoring = location.pathname === "/monitoring";
  const isWorkspace = location.pathname === "/workspace";

  return (
    <div className="nx-app-shell">
      <aside className={`nx-sidebar${sidebarOpen ? " nx-sidebar-open" : ""}`} aria-label="Primary navigation">
        <div className="nx-sidebar-top">
          <Link className="brand" to="/workspace" onClick={() => setSidebarOpen(false)}>
            <span className="brand-mark">N</span>
            <span>NEXUS<span className="brand-period">.</span></span>
          </Link>
          <button
            type="button"
            className="nx-sidebar-close"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close navigation menu"
          >
            ×
          </button>
        </div>

        <nav className="nx-sidebar-nav">
          <div className="nx-nav-group">
            <span className="nx-nav-label">PLATFORM</span>
            <Link
              to="/workspace"
              className={`nx-nav-link${isWorkspace ? " nx-nav-link-active" : ""}`}
              onClick={() => setSidebarOpen(false)}
            >
              <span className="nx-nav-glyph" aria-hidden="true">⊞</span>
              <span>Projects</span>
            </Link>
            <Link
              to="/monitoring"
              className={`nx-nav-link${isMonitoring ? " nx-nav-link-active" : ""}`}
              onClick={() => setSidebarOpen(false)}
            >
              <span className="nx-nav-glyph" aria-hidden="true">◈</span>
              <span>Monitoring & Health</span>
            </Link>
          </div>

          {projectId && (
            <div className="nx-nav-group">
              <span className="nx-nav-label">PROJECT WORKSPACE</span>
              <div className="nx-sidebar-project-pill" title={projectName ?? projectId}>
                <span className="project-header-dot" />
                <span>{projectName ?? "Selected project"}</span>
              </div>
              {projectNavItems.map((item) => (
                <Link
                  key={item.id}
                  to={`/projects/${encodeURIComponent(projectId)}/${item.path}`}
                  className={`nx-nav-link${activeSection === item.id ? " nx-nav-link-active" : ""}`}
                  aria-current={activeSection === item.id ? "page" : undefined}
                  onClick={() => setSidebarOpen(false)}
                >
                  <span className="nx-nav-glyph" aria-hidden="true">{item.glyph}</span>
                  <span>{item.label}</span>
                </Link>
              ))}
            </div>
          )}
        </nav>

        <div className="nx-sidebar-footer">
          <div className="nx-user-row">
            <span className="avatar">{user?.name.slice(0, 1).toUpperCase() ?? "U"}</span>
            <div className="nx-user-meta">
              <strong>{user?.name ?? "Engineer"}</strong>
              <small>{user?.email ?? ""}</small>
            </div>
          </div>
          <button
            type="button"
            className="nx-signout-btn"
            onClick={() => void logout()}
            disabled={authLoading}
          >
            Sign out
          </button>
        </div>
      </aside>

      {sidebarOpen && (
        <div
          className="nx-sidebar-backdrop"
          role="presentation"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <div className="nx-main-column">
        <header className="nx-topbar">
          <div className="nx-topbar-left">
            <button
              type="button"
              className="nx-menu-toggle"
              onClick={() => setSidebarOpen((v) => !v)}
              aria-label="Toggle navigation menu"
            >
              ☰
            </button>
            <div className="nx-breadcrumbs">
              <Link to="/workspace">Workspace</Link>
              {projectId && (
                <>
                  <span aria-hidden="true">/</span>
                  <Link to={`/projects/${encodeURIComponent(projectId)}/overview`}>
                    {projectName ?? "Project"}
                  </Link>
                  {projectStatus && (
                    <span className={`nx-status-chip nx-status-${projectStatus}`}>
                      {projectStatus.toUpperCase()}
                    </span>
                  )}
                </>
              )}
              {isMonitoring && (
                <>
                  <span aria-hidden="true">/</span>
                  <span>Monitoring</span>
                </>
              )}
            </div>
          </div>
          <div className="nx-topbar-right">
            {healthLabel && (
              <Link to="/monitoring" className={`nx-health-chip nx-health-${healthTone}`}>
                <i />
                <span>{healthLabel}</span>
              </Link>
            )}
          </div>
        </header>
        <div className="nx-page-container">{children}</div>
      </div>
    </div>
  );
}
