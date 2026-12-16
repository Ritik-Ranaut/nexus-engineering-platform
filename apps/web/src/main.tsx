import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ProtectedRoute } from "./components/ProtectedRoute";
import { ToastContainer } from "./components/ToastContainer";
import { AuthPage } from "./pages/AuthPage";
import { WorkspacePage } from "./pages/WorkspacePage";
import { ProjectOverviewPage } from "./pages/ProjectOverviewPage";
import { ProjectChatPage } from "./pages/ProjectChatPage";
import { EngineeringIssuesPage } from "./pages/EngineeringIssuesPage";
import { MissionCenterPage } from "./pages/MissionCenterPage";
import { CodeExplorerPage } from "./pages/CodeExplorerPage";
import { EngineeringReportsPage } from "./pages/EngineeringReportsPage";
import { FixProposalsPage } from "./pages/FixProposalsPage";
import { ArchitectureExplorerPage } from "./pages/ArchitectureExplorerPage";
import { TestingEnginePage } from "./pages/TestingEnginePage";
import { GitHubIntelligencePage } from "./pages/GitHubIntelligencePage";
import { MonitoringDebugPage } from "./pages/MonitoringDebugPage";
import { useAuthStore } from "./state/auth.store";
import "./styles.css";

function App() {
  const initialize = useAuthStore((state) => state.initialize);
  React.useEffect(() => {
    void initialize();
  }, [initialize]);

  return (
    <ErrorBoundary>
      <ToastContainer />
      <Routes>
        <Route path="/" element={<Navigate to="/workspace" replace />} />
        <Route path="/login" element={<AuthPage mode="login" />} />
        <Route path="/register" element={<AuthPage mode="register" />} />
        <Route element={<ProtectedRoute />}>
          <Route path="/workspace" element={<WorkspacePage />} />
          <Route path="/monitoring" element={<MonitoringDebugPage mode="monitoring" />} />
          <Route path="/projects/:projectId/overview" element={<ProjectOverviewPage />} />
          <Route path="/projects/:projectId/chat" element={<ProjectChatPage />} />
          <Route path="/projects/:projectId/explorer" element={<CodeExplorerPage />} />
          <Route path="/projects/:projectId/architecture" element={<ArchitectureExplorerPage />} />
          <Route path="/projects/:projectId/issues" element={<EngineeringIssuesPage />} />
          <Route path="/projects/:projectId/missions" element={<MissionCenterPage />} />
          <Route path="/projects/:projectId/reports" element={<EngineeringReportsPage />} />
          <Route path="/projects/:projectId/fixes" element={<FixProposalsPage />} />
          <Route path="/projects/:projectId/testing" element={<TestingEnginePage />} />
          <Route path="/projects/:projectId/github" element={<GitHubIntelligencePage />} />
          <Route path="/projects/:projectId/debug" element={<MonitoringDebugPage mode="debug" />} />
        </Route>
        <Route path="*" element={<Navigate to="/workspace" replace />} />
      </Routes>
    </ErrorBoundary>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><BrowserRouter><App /></BrowserRouter></React.StrictMode>
);
