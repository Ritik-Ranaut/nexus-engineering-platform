import { Link } from "react-router-dom";

export type ProjectNavSection =
  | "overview"
  | "chat"
  | "explorer"
  | "architecture"
  | "issues"
  | "missions"
  | "reports"
  | "fixes"
  | "testing"
  | "github"
  | "debug";

export const projectNavItems: { id: ProjectNavSection; label: string; glyph: string; path: string }[] = [
  { id: "overview", label: "Overview", glyph: "▣", path: "overview" },
  { id: "chat", label: "Assistant", glyph: "→", path: "chat" },
  { id: "explorer", label: "Code & Search", glyph: "⌘", path: "explorer" },
  { id: "architecture", label: "Architecture", glyph: "◇", path: "architecture" },
  { id: "issues", label: "Findings", glyph: "!", path: "issues" },
  { id: "missions", label: "Missions", glyph: "◎", path: "missions" },
  { id: "reports", label: "Reports", glyph: "▤", path: "reports" },
  { id: "fixes", label: "Fix Proposals", glyph: "⌁", path: "fixes" },
  { id: "testing", label: "Testing", glyph: "✓", path: "testing" },
  { id: "github", label: "GitHub", glyph: "⎇", path: "github" },
  { id: "debug", label: "Log Debugger", glyph: "⌬", path: "debug" }
];

export function ProjectNav({ projectId, active }: { projectId: string; active: ProjectNavSection }) {
  return (
    <nav className="issues-nav project-subnav" aria-label="Project navigation">
      {projectNavItems.map((item) => (
        <Link
          key={item.id}
          className={`back-link${active === item.id ? " back-link-active" : ""}`}
          to={`/projects/${encodeURIComponent(projectId)}/${item.path}`}
          aria-current={active === item.id ? "page" : undefined}
        >
          {item.label} <span>{item.glyph}</span>
        </Link>
      ))}
      <Link className="back-link" to="/workspace">Workspace <span>↗</span></Link>
    </nav>
  );
}
