import { Link } from "react-router-dom";

export type ProjectNavSection =
  | "chat"
  | "explorer"
  | "architecture"
  | "issues"
  | "missions"
  | "reports"
  | "fixes";

const navItems: { id: ProjectNavSection; label: string; glyph: string; path: string }[] = [
  { id: "chat", label: "Chat", glyph: "→", path: "chat" },
  { id: "explorer", label: "Code", glyph: "⌘", path: "explorer" },
  { id: "architecture", label: "Graph", glyph: "◇", path: "architecture" },
  { id: "issues", label: "Findings", glyph: "!", path: "issues" },
  { id: "missions", label: "Missions", glyph: "◎", path: "missions" },
  { id: "reports", label: "Reports", glyph: "▤", path: "reports" },
  { id: "fixes", label: "Fixes", glyph: "⌁", path: "fixes" }
];

export function ProjectNav({ projectId, active }: { projectId: string; active: ProjectNavSection }) {
  return (
    <nav className="issues-nav project-subnav" aria-label="Project navigation">
      {navItems.map((item) => (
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
