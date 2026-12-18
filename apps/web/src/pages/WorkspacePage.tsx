import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { io } from "socket.io-client";
import { ConfirmModal } from "../components/ConfirmModal";
import { WorkspaceShell } from "../components/WorkspaceShell";
import {
  aiApi,
  ApiError,
  engineeringApi,
  engineeringReportApi,
  projectApi,
  type AnalysisJob,
  type ImportManifest,
  type Project,
  type SystemHealth
} from "../api/client";
import { useAuthStore } from "../state/auth.store";
import { useToastStore } from "../state/toast.store";
import {
  githubRepositoryUrlError,
  normalizeGitHubRepositoryUrlInput
} from "../utils/github-url";

type ImportSourceMode = "github" | "zip" | "files";
type AIStatus =
  | "Online"
  | "Connecting"
  | "Degraded"
  | "Offline"
  | "Authentication Required"
  | "Configuration Required";

const AI_HEALTH_POLL_MS = 20_000;
const AI_HEALTH_MAX_BACKOFF_MS = 120_000;

const importInProgress = (status: Project["indexingStatus"]) =>
  ["pending", "validating", "discovering", "cloning", "indexing", "analyzing"].includes(status);

const jobInProgress = (job?: AnalysisJob | null) =>
  Boolean(job && ["QUEUED", "IMPORTING", "VERIFYING", "DISCOVERING", "INDEXING", "ANALYZING"].includes(job.status));

const statusLabel: Record<Project["indexingStatus"], string> = {
  empty: "Awaiting source",
  pending: "Pending",
  validating: "Validating repository",
  cloning: "Cloning repository",
  discovering: "Discovering project",
  indexing: "Indexing source",
  analyzing: "Analyzing architecture",
  ready: "Ready for intelligence",
  failed: "Index failed",
  cancelled: "Import cancelled"
};

const STAGES: Project["indexingStatus"][] = ["validating", "cloning", "discovering", "indexing", "analyzing", "ready"];

const ignoredPathPattern = /(^|\/)(node_modules|vendor|\.git|dist|build|coverage|\.next|__pycache__|\.venv|venv|\.turbo|\.nuxt|\.output|target)(\/|$)/i;
const excludedFileNamePattern = /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|gemfile\.lock|poetry\.lock|pipfile\.lock|cargo\.lock|\.env|\.env\.(?!example$|sample$|template$).+|id_rsa|id_ed25519|credentials|secrets\.json)$/i;
const supportedUploadExtPattern = /\.(astro|c|cc|cjs|cpp|cs|css|go|gql|gradle|graphql|h|hcl|hpp|html|ini|java|js|json|jsx|kt|kts|md|mdx|mjs|php|prisma|properties|proto|py|rb|rs|rst|scss|sh|sql|svelte|swift|tf|toml|ts|tsx|txt|vue|xml|yaml|yml)$/i;
const specialUploadNamePattern = /^(dockerfile|makefile|cmakelists\.txt|readme|license|licence|contributing|changelog|gemfile|procfile|jenkinsfile|vagrantfile|brewfile|go\.mod|\.env\.example|\.env\.sample|\.env\.template)$/i;

const isEligibleLocalFile = (relativePath: string) => {
  if (ignoredPathPattern.test(relativePath)) return false;
  const baseName = relativePath.split("/").at(-1) ?? relativePath;
  if (excludedFileNamePattern.test(baseName)) return false;
  if (/\.(pem|p12|pfx|key|crt|cer|min\.js|min\.css|bundle\.js)$/i.test(baseName)) return false;
  return specialUploadNamePattern.test(baseName) || supportedUploadExtPattern.test(baseName);
};

interface ProjectSummaryData {
  fileCount: number;
  languages: string[];
  runsCount: number;
  criticalIssues: number;
  highIssues: number;
  analyzing: boolean;
  analyzed: boolean;
  manifest: ImportManifest | null;
  job: AnalysisJob | null;
}

export function WorkspacePage() {
  const { user } = useAuthStore();
  const pushToast = useToastStore((s) => s.push);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [importMode, setImportMode] = useState<ImportSourceMode>("github");
  const [projectName, setProjectName] = useState("");
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [isFolderSelection, setIsFolderSelection] = useState(false);
  const [skippedLocalCount, setSkippedLocalCount] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [retryingProjectId, setRetryingProjectId] = useState<string | null>(null);
  const [cancellingProjectId, setCancellingProjectId] = useState<string | null>(null);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const [projectToRename, setProjectToRename] = useState<Project | null>(null);
  const [renamingProject, setRenamingProject] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AIStatus>("Connecting");
  const [systemHealth, setSystemHealth] = useState<SystemHealth | null>(null);
  const [summaries, setSummaries] = useState<Record<string, ProjectSummaryData>>({});
  const [cardMessages, setCardMessages] = useState<Record<string, { kind: "error" | "success"; text: string }>>({});
  const prevStatusRef = useRef<Record<string, Project["indexingStatus"]>>({});
  const projectsRef = useRef<Project[]>([]);
  const summariesRef = useRef<Record<string, ProjectSummaryData>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const directoryInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);

  projectsRef.current = projects;
  summariesRef.current = summaries;

  const loadProjects = useCallback(async () => {
    setProjectsLoading(true);
    try {
      setProjects(await projectApi.list());
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load projects");
    } finally {
      setProjectsLoading(false);
    }
  }, []);

  const refreshProjectSummary = useCallback(async (project: Project) => {
    const [structRes, runsRes, manifestRes] = await Promise.allSettled([
      project.indexingStatus === "ready" ? projectApi.structure(project.id) : Promise.resolve(null),
      project.indexingStatus === "ready" ? engineeringApi.listRuns(project.id) : Promise.resolve([]),
      projectApi.manifest(project.id)
    ]);
    const structure = structRes.status === "fulfilled" ? structRes.value : null;
    const runs = runsRes.status === "fulfilled" ? runsRes.value : [];
    const manifestData = manifestRes.status === "fulfilled" ? manifestRes.value : null;
    const latestRun = runs[0];
    const criticalIssues = latestRun?.report?.severityCounts?.critical ?? 0;
    const highIssues = latestRun?.report?.severityCounts?.high ?? 0;

    setSummaries((prev) => ({
      ...prev,
      [project.id]: {
        fileCount: structure?.fileCount ?? manifestData?.manifest?.counts.indexedCount ?? 0,
        languages: structure?.languages ?? manifestData?.manifest?.detectedStack.languages ?? [],
        runsCount: runs.length,
        criticalIssues,
        highIssues,
        analyzing: prev[project.id]?.analyzing ?? false,
        analyzed: runs.length > 0,
        manifest: manifestData?.manifest ?? null,
        job: manifestData?.job ?? null
      }
    }));
  }, []);

  useEffect(() => { void loadProjects(); }, [loadProjects]);

  useEffect(() => {
    const projectsToLoad = projects.filter((p) => {
      const prev = prevStatusRef.current[p.id];
      const justFinishedImport = prev !== undefined && prev !== p.indexingStatus;
      return !summaries[p.id] || justFinishedImport;
    });
    for (const p of projects) {
      prevStatusRef.current[p.id] = p.indexingStatus;
    }
    if (projectsToLoad.length === 0) return;
    for (const p of projectsToLoad) {
      void refreshProjectSummary(p);
    }
  }, [projects, summaries, refreshProjectSummary]);

  const runProjectAudit = async (projectId: string) => {
    setCardMessages((prev) => {
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
    setSummaries((prev) => ({
      ...prev,
      [projectId]: {
        ...(prev[projectId] ?? {
          fileCount: 0,
          languages: [],
          runsCount: 0,
          criticalIssues: 0,
          highIssues: 0,
          analyzed: false,
          manifest: null,
          job: null
        }),
        analyzing: true
      }
    }));
    try {
      const result = await engineeringApi.run(
        projectId,
        "Comprehensive security, code quality, performance, testing, and documentation analysis"
      );
      const criticalIssues = result.issues.filter((i) => i.severity === "critical").length;
      const highIssues = result.issues.filter((i) => i.severity === "high").length;

      engineeringReportApi.generate(projectId, "project_health").catch((e) => {
        console.warn("Auto-report generation background note:", e);
      });

      setSummaries((prev) => ({
        ...prev,
        [projectId]: {
          ...(prev[projectId] ?? { fileCount: 0, languages: [], manifest: null, job: null }),
          runsCount: (prev[projectId]?.runsCount ?? 0) + 1,
          criticalIssues,
          highIssues,
          analyzing: false,
          analyzed: true
        }
      }));
      const message = `AI Analysis completed: ${result.issues.length} verified findings detected across ${result.run.selectedAgents?.join(", ") || "specialists"}. Project Health Report generated.`;
      setSuccessMessage(message);
      setCardMessages((prev) => ({ ...prev, [projectId]: { kind: "success", text: message } }));
    } catch (auditErr) {
      const message = auditErr instanceof Error ? auditErr.message : "AI analysis failed";
      setSummaries((prev) => ({
        ...prev,
        [projectId]: {
          ...(prev[projectId] ?? {
            fileCount: 0,
            languages: [],
            runsCount: 0,
            criticalIssues: 0,
            highIssues: 0,
            analyzed: false,
            manifest: null,
            job: null
          }),
          analyzing: false
        }
      }));
      setError(message);
      setCardMessages((prev) => ({ ...prev, [projectId]: { kind: "error", text: message } }));
    }
  };

  const activePipelineProjects = projects.filter(
    (project) => importInProgress(project.indexingStatus) || jobInProgress(summaries[project.id]?.job)
  );
  const hasActivePipeline = activePipelineProjects.length > 0;
  const activePipelineIds = activePipelineProjects.map((project) => project.id).join(",");

  useEffect(() => {
    if (!hasActivePipeline) return;
    const intervalId = window.setInterval(() => {
      projectApi.list().then((latestProjects) => {
        setProjects(latestProjects);
        for (const p of latestProjects) {
          if (importInProgress(p.indexingStatus) || jobInProgress(summariesRef.current[p.id]?.job)) {
            void refreshProjectSummary(p);
          }
        }
      }).catch((loadError: unknown) => {
        setError(loadError instanceof Error ? loadError.message : "Could not refresh project status");
      });
    }, 3000);
    return () => window.clearInterval(intervalId);
  }, [hasActivePipeline, refreshProjectSummary]);

  useEffect(() => {
    const ids = activePipelineIds ? activePipelineIds.split(",") : [];
    if (ids.length === 0) return;
    const socket = io({ withCredentials: true, reconnection: true, path: "/socket.io" });
    const subscribe = () => {
      for (const id of ids) {
        socket.emit("project:subscribe", id);
      }
    };
    socket.on("connect", subscribe);
    socket.on("project:import-progress", (event: {
      projectId: string;
      status: Project["indexingStatus"];
      jobStatus?: AnalysisJob["status"];
      progressPercent?: number;
      message?: string;
      error?: string;
    }) => {
      setProjects((current) => current.map((project) => project.id === event.projectId
        ? { ...project, indexingStatus: event.status, indexingError: event.error }
        : project
      ));
      if (event.jobStatus) {
        setSummaries((prev) => {
          const existing = prev[event.projectId];
          const baseSummary: ProjectSummaryData = existing ?? {
            fileCount: 0,
            languages: [],
            runsCount: 0,
            criticalIssues: 0,
            highIssues: 0,
            analyzing: event.jobStatus === "ANALYZING",
            analyzed: false,
            manifest: null,
            job: null
          };
          return {
            ...prev,
            [event.projectId]: {
              ...baseSummary,
              job: baseSummary.job
                ? {
                  ...baseSummary.job,
                  status: event.jobStatus!,
                  progressPercent: event.progressPercent ?? baseSummary.job.progressPercent,
                  currentStage: event.message ?? baseSummary.job.currentStage
                }
                : {
                  jobId: "live",
                  sourceType: "github",
                  generation: 0,
                  status: event.jobStatus!,
                  currentStage: event.message ?? "Running",
                  progressPercent: event.progressPercent ?? 0,
                  stages: [],
                  warnings: [],
                  createdAt: new Date().toISOString()
                }
            }
          };
        });
      }
      if (
        event.status === "ready" ||
        event.status === "failed" ||
        event.status === "cancelled" ||
        event.jobStatus === "COMPLETED" ||
        event.jobStatus === "PARTIALLY_COMPLETED" ||
        event.jobStatus === "FAILED" ||
        event.jobStatus === "CANCELLED"
      ) {
        const matched = projectsRef.current.find((item) => item.id === event.projectId);
        if (matched) void refreshProjectSummary({ ...matched, indexingStatus: event.status });
      }
    });
    return () => { void socket.close(); };
  }, [activePipelineIds, refreshProjectSummary]);

  useEffect(() => {
    if (projectName.trim()) return;
    if (importMode === "github") {
      const normalized = normalizeGitHubRepositoryUrlInput(repositoryUrl);
      const repositoryName = normalized
        .match(/^https:\/\/(?:www\.)?github\.com\/[^/]+\/([^/?#]+)/i)?.[1]
        ?.replace(/\.git$/i, "")
        .replace(/[-_]+/g, " ");
      if (repositoryName) setProjectName(repositoryName);
    } else if (importMode === "zip" && zipFile) {
      const derived = zipFile.name.replace(/\.zip$/i, "").replace(/[-_]+/g, " ").trim();
      if (derived) setProjectName(derived);
    }
  }, [projectName, repositoryUrl, zipFile, importMode]);

  useEffect(() => {
    directoryInput.current?.setAttribute("webkitdirectory", "");
    directoryInput.current?.setAttribute("directory", "");
  }, [importMode]);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    let lastStatus: string | null = null;
    let failures = 0;
    let timer: number | undefined;
    let controller: AbortController | undefined;

    const poll = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      controller = new AbortController();
      let delay = AI_HEALTH_POLL_MS;
      try {
        const health = await aiApi.health(controller.signal);
        const online = health.ollama.connected &&
          health.ollama.chatModelAvailable && health.ollama.embeddingModelAvailable;
        const providerConnected = health.ollama.connected;
        const status = health.status ?? (online ? "healthy" : providerConnected ? "degraded" : "unavailable");
        if (active) {
          setAiStatus(
            health.healthState === "configuration_required"
              ? "Configuration Required"
              : status === "healthy"
                ? "Online"
                : status === "unavailable"
                  ? "Offline"
                  : "Degraded"
          );
          failures = status === "healthy" ? 0 : failures + 1;
        }
        if (active && lastStatus !== status) {
          lastStatus = status;
          try {
            setSystemHealth(await aiApi.systemHealth(controller.signal));
          } catch {
            if (controller.signal.aborted) return;
          }
        }
        if (status !== "healthy") {
          delay = Math.min(AI_HEALTH_POLL_MS * 2 ** (failures - 1), AI_HEALTH_MAX_BACKOFF_MS);
        }
      } catch (pollError) {
        if (!active || controller.signal.aborted) return;
        failures += 1;
        if (pollError instanceof ApiError && pollError.status === 401) {
          setAiStatus("Authentication Required");
        } else if (pollError instanceof ApiError && pollError.status === 0) {
          setAiStatus("Offline");
        } else {
          setAiStatus("Degraded");
        }
        delay = Math.min(AI_HEALTH_POLL_MS * 2 ** (failures - 1), AI_HEALTH_MAX_BACKOFF_MS);
      } finally {
        inFlight = false;
        if (active) timer = window.setTimeout(poll, delay);
      }
    };

    timer = window.setTimeout(poll, 0);
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      controller?.abort();
    };
  }, []);

  const handleLocalFileSelection = (selected: FileList | null, fromFolder: boolean) => {
    const rawList = Array.from(selected ?? []);
    const eligible = rawList.filter((file) => isEligibleLocalFile(file.webkitRelativePath || file.name));
    setFiles(eligible);
    setIsFolderSelection(fromFolder);
    setSkippedLocalCount(rawList.length - eligible.length);
  };

  const createAndIndex = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setSuccessMessage(null);

    if (importMode === "github") {
      const normalizedRepositoryUrl = normalizeGitHubRepositoryUrlInput(repositoryUrl);
      const urlError = githubRepositoryUrlError(normalizedRepositoryUrl);
      if (urlError) {
        setError(urlError);
        return;
      }
      const derivedName = normalizedRepositoryUrl
        .match(/^https:\/\/(?:www\.)?github\.com\/[^/]+\/([^/?#]+)/i)?.[1]
        ?.replace(/\.git$/i, "")
        ?.replace(/[-_]+/g, " ");
      const finalProjectName = projectName.trim() || derivedName || "Imported Project";
      setSubmitting(true);
      try {
        const project = await projectApi.create({
          name: finalProjectName,
          repositoryUrl: normalizedRepositoryUrl
        });
        setProjects((current) => [project, ...current]);
        await projectApi.importRepository(project.id);
        setSuccessMessage("GitHub import and automated analysis pipeline started. Progress updates appear live below.");
        setProjectName("");
        setRepositoryUrl("");
        await loadProjects();
      } catch (submitError) {
        await loadProjects();
        setError(submitError instanceof ApiError
          ? submitError.message
          : submitError instanceof Error ? submitError.message : "GitHub import failed");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (importMode === "zip") {
      if (!zipFile) {
        setError("Choose a .zip archive to import.");
        return;
      }
      if (!zipFile.name.toLowerCase().endsWith(".zip")) {
        setError("Select a valid .zip file.");
        return;
      }
      if (zipFile.size > 25_000_000) {
        setError("ZIP archive exceeds the 25 MB upload limit.");
        return;
      }
      const finalProjectName = projectName.trim() || zipFile.name.replace(/\.zip$/i, "").replace(/[-_]+/g, " ") || "ZIP Project";
      setSubmitting(true);
      try {
        const project = await projectApi.create({ name: finalProjectName });
        setProjects((current) => [project, ...current]);
        const result = await projectApi.importZip(project.id, zipFile);
        setSuccessMessage(`ZIP extracted (${result.data.filesEligible} eligible of ${result.data.filesDiscovered} files). Indexing and automated analysis are running.`);
        setProjectName("");
        setZipFile(null);
        if (zipInput.current) zipInput.current.value = "";
        await loadProjects();
      } catch (submitError) {
        await loadProjects();
        setError(submitError instanceof ApiError
          ? submitError.message
          : submitError instanceof Error ? submitError.message : "ZIP import failed");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (files.length === 0) {
      setError("Choose eligible source or documentation files to index.");
      return;
    }
    if (files.length > 100 || files.reduce((total, file) => total + file.size, 0) > 4_000_000) {
      setError("Local uploads support up to 100 eligible files (4 MB combined). Use a ZIP archive for larger projects.");
      return;
    }
    const finalProjectName = projectName.trim() || "Local Project";
    setSubmitting(true);
    try {
      const project = await projectApi.create({ name: finalProjectName });
      setProjects((current) => [project, ...current]);
      const sourceFiles = await Promise.all(files.map(async (file) => ({
        path: file.webkitRelativePath || file.name,
        content: await file.text()
      })));
      await projectApi.index(project.id, sourceFiles, {
        autoAnalyze: true,
        sourceType: isFolderSelection ? "folder" : "files"
      });
      setSuccessMessage("Local files indexed and automated AI engineering analysis started.");
      setProjectName("");
      setFiles([]);
      setSkippedLocalCount(0);
      if (fileInput.current) fileInput.current.value = "";
      if (directoryInput.current) directoryInput.current.value = "";
      await loadProjects();
    } catch (submitError) {
      await loadProjects();
      setError(submitError instanceof ApiError
        ? submitError.message
        : submitError instanceof Error ? submitError.message : "Project setup failed");
    } finally {
      setSubmitting(false);
    }
  };

  const cancelRepositoryImport = async (projectId: string) => {
    setCancellingProjectId(projectId);
    setError(null);
    setSuccessMessage(null);
    try {
      await projectApi.cancelImport(projectId);
      await loadProjects();
      setSuccessMessage("Repository import cancelled.");
    } catch (importError) {
      const message = importError instanceof ApiError
        ? importError.message
        : importError instanceof Error ? importError.message : "Could not cancel the import";
      await loadProjects();
      setError(message);
    } finally {
      setCancellingProjectId(null);
    }
  };

  const retryProjectPipeline = async (projectId: string) => {
    setRetryingProjectId(projectId);
    setError(null);
    setSuccessMessage(null);
    try {
      const result = await projectApi.retryJob(projectId);
      await loadProjects();
      const target = projects.find((item) => item.id === projectId);
      if (target) await refreshProjectSummary(target);
      setSuccessMessage(
        result.mode === "analysis"
          ? "Re-running AI engineering analysis on the verified project snapshot."
          : "Repository import and analysis pipeline restarted."
      );
    } catch (importError) {
      const message = importError instanceof ApiError
        ? importError.message
        : importError instanceof Error ? importError.message : "Retry failed";
      await loadProjects();
      setError(message);
    } finally {
      setRetryingProjectId(null);
    }
  };

  const confirmDeleteProject = async () => {
    if (!projectToDelete) return;
    setDeletingProject(true);
    try {
      await projectApi.remove(projectToDelete.id);
      const deletedId = projectToDelete.id;
      setProjects((current) => current.filter((p) => p.id !== deletedId));
      setSummaries((prev) => {
        const next = { ...prev };
        delete next[deletedId];
        return next;
      });
      setCardMessages((prev) => {
        const next = { ...prev };
        delete next[deletedId];
        return next;
      });
      pushToast({ kind: "success", title: "Project deleted", message: `${projectToDelete.name} and its indexed artifacts were removed.` });
      setProjectToDelete(null);
    } catch (deleteErr) {
      pushToast({
        kind: "error",
        title: "Delete failed",
        message: deleteErr instanceof ApiError ? deleteErr.message : "Could not delete project"
      });
    } finally {
      setDeletingProject(false);
    }
  };

  const confirmRenameProject = async (nextName?: string) => {
    if (!projectToRename || !nextName) return;
    setRenamingProject(true);
    try {
      const updated = await projectApi.update(projectToRename.id, { name: nextName });
      setProjects((current) => current.map((p) => (p.id === updated.id ? updated : p)));
      pushToast({ kind: "success", title: "Project renamed", message: `Updated to ${updated.name}.` });
      setProjectToRename(null);
    } catch (renameErr) {
      pushToast({
        kind: "error",
        title: "Rename failed",
        message: renameErr instanceof ApiError ? renameErr.message : "Could not rename project"
      });
    } finally {
      setRenamingProject(false);
    }
  };

  const totalFiles = Object.values(summaries).reduce((acc, s) => acc + s.fileCount, 0);
  const totalAudits = Object.values(summaries).reduce((acc, s) => acc + s.runsCount, 0);
  const shellHealthTone = aiStatus === "Online" ? "online" : aiStatus === "Offline" ? "offline" : aiStatus === "Connecting" ? "connecting" : "degraded";

  return (
    <WorkspaceShell healthLabel={`AI: ${aiStatus}`} healthTone={shellHealthTone}>
      <ConfirmModal
        open={projectToDelete !== null}
        title="Delete project?"
        description={`This permanently removes "${projectToDelete?.name ?? ""}", including its indexed chunks, findings, reports, conversations, missions, and fix proposals.`}
        confirmLabel="Delete project"
        tone="danger"
        busy={deletingProject}
        onConfirm={() => void confirmDeleteProject()}
        onCancel={() => setProjectToDelete(null)}
      />
      <ConfirmModal
        open={projectToRename !== null}
        title="Rename project"
        description={`Enter a new display name for "${projectToRename?.name ?? ""}".`}
        confirmLabel="Save name"
        inputLabel="Project name"
        inputPlaceholder={projectToRename?.name ?? ""}
        busy={renamingProject}
        onConfirm={(val) => void confirmRenameProject(val)}
        onCancel={() => setProjectToRename(null)}
      />
      <section className="workspace-content project-dashboard">
        <div className="workspace-eyebrow"><span className="status-dot" /> ENGINEERING INTELLIGENCE PLATFORM</div>
        <h1>Deep architectural analysis<br /><span>grounded in your code.</span></h1>
        <p className="workspace-lede">Import from a GitHub URL, ZIP archive, or local folder to verify file integrity, map architecture, and automatically run evidence-based engineering analysis.</p>

        {/* Global intelligence & live service health strip */}
        <div className="engineering-stats-strip">
          <div className="stat-card">
            <span className="stat-label">Indexed Projects</span>
            <span className="stat-value">{projects.length}</span>
            <span className="stat-sub">{projects.filter((p) => p.indexingStatus === "ready").length} ready for intelligence</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Source Files</span>
            <span className="stat-value">{totalFiles > 0 ? totalFiles : "—"}</span>
            <span className="stat-sub">Verified & chunked vectors</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Engineering Runs</span>
            <span className="stat-value">{totalAudits}</span>
            <span className="stat-sub">Static + multi-agent audits</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Service Health</span>
            <span className={`stat-value ${aiStatus === "Online" && systemHealth?.mongodb !== false ? "text-success" : "text-warn"}`}>
              {aiStatus.toUpperCase()}
            </span>
            <span className="stat-sub">
              DB: {systemHealth?.services.mongodb.status ?? "checking"} · AI: {aiStatus} · Git: {systemHealth?.services.git.available ? "ready" : "fallback"}
            </span>
          </div>
        </div>

        <section className="project-create-card">
          <div className="section-heading">
            <div><span className="card-overline">REPOSITORY & SOURCE INGESTION</span><h2>Ingest a Project</h2></div>
            <span className={`local-badge${aiStatus === "Online" ? " ai-ready" : " ai-unavailable"}`} aria-live="polite"><i className="status-dot" /> {aiStatus.toUpperCase()}</span>
          </div>

          <div className="import-mode-tabs" role="tablist" aria-label="Import source type">
            <button
              type="button"
              role="tab"
              aria-selected={importMode === "github"}
              className={`import-mode-tab${importMode === "github" ? " active" : ""}`}
              onClick={() => { setImportMode("github"); setError(null); }}
            >
              GitHub URL
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={importMode === "zip"}
              className={`import-mode-tab${importMode === "zip" ? " active" : ""}`}
              onClick={() => { setImportMode("zip"); setError(null); }}
            >
              ZIP Archive (.zip)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={importMode === "files"}
              className={`import-mode-tab${importMode === "files" ? " active" : ""}`}
              onClick={() => { setImportMode("files"); setError(null); }}
            >
              Local Folder / Files
            </button>
          </div>

          <form className="project-form" onSubmit={(event) => void createAndIndex(event)}>
            <label className="field">
              <span>Project name {(importMode === "github" && repositoryUrl.trim()) || (importMode === "zip" && zipFile) ? <small className="field-hint">(auto-derived if blank)</small> : null}</span>
              <input
                value={projectName}
                onChange={(event) => setProjectName(event.target.value)}
                maxLength={120}
                required={importMode === "files"}
                placeholder="e.g. Payments Microservice"
              />
            </label>

            {importMode === "github" && (
              <label className="field">
                <span>GitHub repository or branch URL <em>imports, verifies & analyzes automatically</em></span>
                <input
                  type="text"
                  value={repositoryUrl}
                  onChange={(event) => setRepositoryUrl(event.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="https://github.com/owner/repository or .../tree/branch"
                />
              </label>
            )}

            {importMode === "zip" && (
              <div className="field source-picker">
                <span>Upload ZIP archive (.zip)</span>
                <label className="file-picker-face">
                  <input
                    ref={zipInput}
                    type="file"
                    accept=".zip,application/zip,application/x-zip-compressed"
                    onChange={(event) => setZipFile(event.target.files?.[0] ?? null)}
                  />
                  <span className="upload-symbol">⇪</span>
                  <span className="file-picker-copy">
                    <strong>{zipFile ? `${zipFile.name} (${(zipFile.size / 1024).toFixed(1)} KB)` : "Choose a .zip project archive"}</strong>
                    <small>Up to 25 MB compressed · up to 1,000 eligible files · ZIP Slip & binary protections enforced</small>
                  </span>
                </label>
              </div>
            )}

            {importMode === "files" && (
              <div className="field source-picker">
                <span>Upload source files or a local folder</span>
                <label className="file-picker-face">
                  <input ref={fileInput} type="file" multiple onChange={(event) => handleLocalFileSelection(event.target.files, false)} />
                  <span className="upload-symbol">↑</span>
                  <span className="file-picker-copy">
                    <strong>
                      {files.length
                        ? `${files.length} eligible file${files.length === 1 ? "" : "s"} selected${skippedLocalCount > 0 ? ` (${skippedLocalCount} ignored/excluded)` : ""}`
                        : "Choose source files"}
                    </strong>
                    <small>Up to 100 eligible files · 4 MB total · node_modules, .git, lockfiles & secrets excluded automatically</small>
                  </span>
                </label>
                <input ref={directoryInput} className="directory-file-input" type="file" multiple onChange={(event) => handleLocalFileSelection(event.target.files, true)} />
                <button className="folder-picker-button" type="button" onClick={() => directoryInput.current?.click()}>Or choose a local folder</button>
              </div>
            )}

            {aiStatus !== "Online" && aiStatus !== "Connecting" && (
              <div className="ai-notice" role="status">
                {aiStatus === "Authentication Required"
                  ? "Your session needs attention before AI health can be checked."
                  : `${aiStatus}. Static discovery & deterministic security/quality checks still run, while AI chat & multi-agent audits require Ollama models.`}
              </div>
            )}
            {error && <div className="form-alert" role="alert">{error}</div>}
            {successMessage && <div className="form-success" role="status">{successMessage}</div>}
            <button className="primary-button" type="submit" disabled={submitting}>
              {submitting
                ? <><span className="button-spinner" /> Starting import & analysis…</>
                : <>Import and Analyze Project <span aria-hidden="true">→</span></>}
            </button>
          </form>
        </section>

        <section className="projects-section">
          <div className="section-heading">
            <div><span className="card-overline">PROJECT PORTFOLIO</span><h2>Active Intelligence Cards <span className="count-pill">{projects.length}</span></h2></div>
            <span className="project-caption">ISOLATED VECTOR EMBEDDINGS & MANIFEST VERIFICATION</span>
          </div>
          {projectsLoading ? (
            <div className="project-empty"><span className="loading-orbit" /><span>Loading engineering intelligence cards…</span></div>
          ) : projects.length === 0 ? (
            <div className="project-empty"><span className="empty-mark">＋</span><strong>No projects indexed</strong><span>Import a GitHub repository URL, ZIP archive, or local folder above to begin.</span></div>
          ) : (
            <div className="project-cards-grid">
              {projects.map((project) => {
                const summary = summaries[project.id];
                const job = summary?.job;
                const manifest = summary?.manifest;
                const isImporting = importInProgress(project.indexingStatus);
                const isPipelineActive = isImporting || jobInProgress(job);
                const currentStageIdx = STAGES.indexOf(project.indexingStatus);

                return (
                  <article className="project-intelligence-card" key={project.id}>
                    <div className="card-header-row">
                      <div className="project-avatar" aria-hidden="true">{project.name.slice(0, 1).toUpperCase()}</div>
                      <div className="project-title-area">
                        <h3>{project.name}</h3>
                        <span className="project-repo-link" title={project.repositoryUrl ?? (manifest?.sourceType === "zip" ? "ZIP Archive" : "Local files")}>
                          {project.repositoryUrl ? (
                            <>🔗 {project.repositoryUrl.replace(/^https:\/\/(?:www\.)?github\.com\//i, "")}{manifest?.branch ? ` (${manifest.branch})` : ""}</>
                          ) : manifest?.sourceType === "zip" ? (
                            <>🗜 ZIP archive</>
                          ) : (
                            <>📁 Local source files</>
                          )}
                        </span>
                      </div>
                      <span className={`project-status-pill status-${project.indexingStatus}`}>
                        <i /> {job?.status === "ANALYZING" ? "Analyzing (AI)" : statusLabel[project.indexingStatus]}
                      </span>
                    </div>

                    {/* Live pipeline progress (import + verification + indexing + automatic AI analysis) */}
                    {isPipelineActive && (
                      <div className="import-stepper">
                        <div className="stepper-header">
                          <span className="stepper-title">{job?.currentStage ?? "Ingestion Pipeline Progress"}</span>
                          {job && <strong>{job.progressPercent}%</strong>}
                        </div>
                        <div className="stepper-track">
                          {["validating", "cloning", "discovering", "indexing", "analyzing"].map((step, idx) => {
                            const effectiveIdx = job?.status === "ANALYZING" ? 4 : currentStageIdx;
                            const isDone = effectiveIdx > idx;
                            const isCurrent = (job?.status === "ANALYZING" && step === "analyzing") || project.indexingStatus === step;
                            return (
                              <div key={step} className={`step-node ${isDone ? "step-done" : isCurrent ? "step-active" : "step-pending"}`}>
                                <div className="step-circle">{isDone ? "✓" : idx + 1}</div>
                                <span className="step-name">{step}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {project.indexingError && (
                      <div className="project-card-error">
                        <strong>Pipeline Error:</strong> {project.indexingError}
                      </div>
                    )}

                    {job?.warnings && job.warnings.length > 0 && !isPipelineActive && (
                      <div className="project-card-warning">
                        <strong>Pipeline Note ({job.status}):</strong> {job.warnings[0]}
                      </div>
                    )}

                    {/* Metrics Matrix */}
                    <div className="metrics-matrix">
                      <div className="metric-box">
                        <span className="metric-label">Files</span>
                        <span className="metric-val">{summary ? summary.fileCount : "—"}</span>
                      </div>
                      <div className="metric-box">
                        <span className="metric-label">Audits</span>
                        <span className="metric-val">{summary ? summary.runsCount : 0}</span>
                      </div>
                      <div className="metric-box">
                        <span className="metric-label">Critical</span>
                        <span className={`metric-val ${summary && summary.criticalIssues > 0 ? "text-danger" : ""}`}>
                          {summary ? summary.criticalIssues : 0}
                        </span>
                      </div>
                      <div className="metric-box">
                        <span className="metric-label">High</span>
                        <span className={`metric-val ${summary && summary.highIssues > 0 ? "text-warn" : ""}`}>
                          {summary ? summary.highIssues : 0}
                        </span>
                      </div>
                    </div>

                    {/* Import Manifest & Integrity Verification Summary */}
                    {manifest && (
                      <div className="manifest-summary-box">
                        <div className="manifest-summary-head">
                          <span>IMPORT MANIFEST · {manifest.sourceType.toUpperCase()}</span>
                          <span className={`manifest-integrity integrity-${manifest.integrityStatus}`}>
                            {manifest.integrityStatus === "verified" ? "✓ Integrity Verified" : `⚠ ${manifest.integrityStatus}`}
                          </span>
                        </div>
                        <div className="manifest-counts-row">
                          <span>Discovered: <strong>{manifest.counts.totalDiscovered}</strong></span>
                          <span>Indexed: <strong>{manifest.counts.indexedCount}</strong></span>
                          <span>Excluded: <strong>{manifest.counts.excludedCount}</strong></span>
                          <span>Failed: <strong>{manifest.counts.failedCount}</strong></span>
                        </div>
                        {manifest.detectedStack.frameworks.length > 0 && (
                          <div className="languages-strip">
                            <span className="strip-title">Frameworks:</span>
                            {manifest.detectedStack.frameworks.slice(0, 8).map((fw) => (
                              <span key={fw} className="lang-tag">{fw}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Detected Languages */}
                    {summary && summary.languages && summary.languages.length > 0 && (
                      <div className="languages-strip">
                        <span className="strip-title">Stack:</span>
                        {summary.languages.map((lang) => (
                          <span key={lang} className="lang-tag">{lang}</span>
                        ))}
                      </div>
                    )}

                    {cardMessages[project.id] && (
                      <div
                        className={`card-feedback ${cardMessages[project.id]!.kind === "error" ? "card-feedback-error" : "card-feedback-success"}`}
                        role={cardMessages[project.id]!.kind === "error" ? "alert" : "status"}
                      >
                        {cardMessages[project.id]!.text}
                      </div>
                    )}

                    {/* Card Actions */}
                    <div className="project-card-footer">
                      {project.indexingStatus === "ready" && (
                        <>
                          <div className="quick-audit-row">
                            <button
                              type="button"
                              className="quick-audit-button"
                              disabled={summary?.analyzing || jobInProgress(job)}
                              onClick={() => void runProjectAudit(project.id)}
                            >
                              {summary?.analyzing || job?.status === "ANALYZING"
                                ? "⚡ Running Multi-Agent Audit…"
                                : summary?.analyzed
                                  ? "⚡ Re-run AI Analysis"
                                  : "⚡ Trigger AI Analysis"}
                            </button>
                          </div>
                          <div className="project-action-commands">
                            <Link className="action-pill primary" to={`/projects/${project.id}/overview`}>Overview <span>▣</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/chat`}>Ask AI <span>→</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/explorer`}>Code <span>⌘</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/architecture`}>Graph <span>◇</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/issues`}>Findings <span>↗</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/missions`}>Missions</Link>
                            <Link className="action-pill" to={`/projects/${project.id}/reports`}>Reports <span>▤</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/fixes`}>Fixes <span>⌁</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/testing`}>Tests <span>✓</span></Link>
                            <Link className="action-pill" to={`/projects/${project.id}/debug`}>Logs <span>⌬</span></Link>
                          </div>
                        </>
                      )}

                      <div className="nx-card-manage-row">
                        <button
                          type="button"
                          className="nx-btn-ghost"
                          onClick={() => setProjectToRename(project)}
                        >
                          Rename
                        </button>
                        <button
                          type="button"
                          className="nx-btn-ghost nx-btn-ghost-danger"
                          onClick={() => setProjectToDelete(project)}
                        >
                          Delete
                        </button>
                      </div>

                      {((project.repositoryUrl && ["failed", "cancelled"].includes(project.indexingStatus)) ||
                        ((project.repositoryUrl || project.indexingStatus === "ready") && job && ["FAILED", "PARTIALLY_COMPLETED"].includes(job.status))) && (
                        <div className="retry-row">
                          <button
                            className="retry-button"
                            type="button"
                            disabled={retryingProjectId === project.id}
                            onClick={() => void retryProjectPipeline(project.id)}
                          >
                            {retryingProjectId === project.id ? "Retrying Pipeline…" : "↻ Retry Failed / Partial Pipeline"}
                          </button>
                        </div>
                      )}

                      {isPipelineActive && (
                        <div className="cancel-row">
                          <button
                            className="cancel-button"
                            type="button"
                            disabled={cancellingProjectId === project.id}
                            onClick={() => void cancelRepositoryImport(project.id)}
                          >
                            {cancellingProjectId === project.id ? "Cancelling…" : "✕ Cancel Pipeline"}
                          </button>
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
        <div className="workspace-meta"><span>Signed in as <strong>{user?.email}</strong></span><span>Local isolated vector search &amp; memory <i className="status-dot" /></span></div>
      </section>
    </WorkspaceShell>
  );
}
