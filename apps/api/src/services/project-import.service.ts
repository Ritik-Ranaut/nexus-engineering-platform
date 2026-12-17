import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { AnalysisJob, type AnalysisJobStatus } from "../models/analysis-job.model.js";
import { ImportManifest } from "../models/import-manifest.model.js";
import { Project } from "../models/project.model.js";
import { emitProjectImportProgress } from "../realtime/mission-socket.js";
import { AppError } from "../utils/app-error.js";
import {
  persistEngineeringAnalysisResult,
  runEngineeringAnalysis
} from "./engineering-analysis.service.js";
import { generateEngineeringReport } from "./engineering-report.service.js";
import {
  fetchPublicGitHubRepositoryFiles,
  getDiscoveryForFiles
} from "./github-repository.service.js";
import {
  activeImportStatuses,
  getOwnedProject,
  indexProjectFiles
} from "./project.service.js";
import { extractZipArchiveFiles } from "./zip-import.service.js";

const importControllers = new Map<string, AbortController>();

const inFlightStatuses = ["pending", ...activeImportStatuses];
const activeJobStatuses: AnalysisJobStatus[] = [
  "QUEUED",
  "IMPORTING",
  "VERIFYING",
  "DISCOVERING",
  "INDEXING",
  "ANALYZING"
];

type ImportStatus =
  | "pending"
  | "validating"
  | "cloning"
  | "discovering"
  | "indexing"
  | "analyzing"
  | "ready"
  | "failed"
  | "cancelled";

const defaultJobStages = () => ([
  { name: "QUEUED", status: "completed" as const, message: "Pipeline queued", updatedAt: new Date() },
  { name: "IMPORTING", status: "pending" as const, updatedAt: new Date() },
  { name: "VERIFYING", status: "pending" as const, updatedAt: new Date() },
  { name: "DISCOVERING", status: "pending" as const, updatedAt: new Date() },
  { name: "INDEXING", status: "pending" as const, updatedAt: new Date() },
  { name: "ANALYZING", status: "pending" as const, updatedAt: new Date() }
]);

const publishStatus = (
  projectId: string,
  status: ImportStatus,
  options: {
    error?: string;
    jobStatus?: AnalysisJobStatus;
    progressPercent?: number;
    message?: string;
    analysisRunId?: string;
    reportId?: string;
  } = {}
) => {
  emitProjectImportProgress({
    projectId,
    status,
    jobStatus: options.jobStatus,
    progressPercent: options.progressPercent,
    analysisRunId: options.analysisRunId,
    reportId: options.reportId,
    message: options.message ?? (
      status === "ready"
        ? "Repository import completed"
        : status === "cancelled"
          ? "Repository import was cancelled"
          : status === "failed"
            ? "Repository import failed"
            : `Repository import status: ${status}`
    ),
    error: options.error,
    createdAt: new Date().toISOString()
  });
};

const updateJobStage = async (
  jobId: string,
  status: AnalysisJobStatus,
  progressPercent: number,
  currentStage: string,
  stageUpdates: Partial<Record<string, { status: "pending" | "running" | "completed" | "failed" | "skipped"; message?: string }>> = {},
  extra: Record<string, unknown> = {}
) => {
  const job = await AnalysisJob.findOne({ jobId });
  if (!job) return;
  job.status = status;
  job.progressPercent = progressPercent;
  job.currentStage = currentStage;
  for (const [stageName, update] of Object.entries(stageUpdates)) {
    if (!update) continue;
    const target = job.stages.find((item) => item.name === stageName);
    if (target) {
      target.status = update.status;
      if (update.message !== undefined) target.message = update.message;
      target.updatedAt = new Date();
    }
  }
  if (extra.generation !== undefined) job.generation = Number(extra.generation);
  if (extra.warnings) job.warnings = extra.warnings as string[];
  if (extra.failure) job.failure = extra.failure as { code: string; message: string };
  if (extra.analysisRunId) job.analysisRunId = String(extra.analysisRunId);
  if (extra.reportId) job.reportId = String(extra.reportId);
  if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED", "CANCELLED"].includes(status)) {
    job.completedAt = new Date();
  }
  await job.save();
};

const runPostIndexAnalysis = async (
  projectId: string,
  ownerId: string,
  jobId: string,
  generation: number,
  signal: AbortSignal,
  options: { runAnalysisInTest?: boolean } = {}
) => {
  await updateJobStage(
    jobId,
    "ANALYZING",
    80,
    "Running comprehensive multi-agent AI analysis and report generation",
    {
      IMPORTING: { status: "completed" },
      VERIFYING: { status: "completed" },
      DISCOVERING: { status: "completed" },
      INDEXING: { status: "completed", message: "Vectors, files, and static checks stored" },
      ANALYZING: { status: "running", message: "Running AI specialist agents & report builder" }
    },
    { generation }
  );
  publishStatus(projectId, "analyzing", {
    jobStatus: "ANALYZING",
    progressPercent: 80,
    message: "Source indexed. Running multi-agent engineering analysis…"
  });

  const manifest = await ImportManifest.findOne({ ownerId, projectId, generation }).lean();
  const failedCount = manifest?.counts?.failedCount ?? 0;
  const indexedCount = manifest?.counts?.indexedCount ?? 0;
  const importedCount = manifest?.counts?.importedCount ?? 0;
  const manifestWarnings: string[] = [];
  if (!manifest) {
    manifestWarnings.push("Import manifest was not found; completeness could not be verified.");
  } else {
    if (failedCount > 0) {
      manifestWarnings.push(`${failedCount} eligible file(s) failed during import.`);
    }
    if (indexedCount < importedCount) {
      manifestWarnings.push(
        `Only ${indexedCount} of ${importedCount} eligible imported file(s) were indexed.`
      );
    }
    if (manifest.integrityStatus !== "verified") {
      manifestWarnings.push(`Import manifest integrity status is "${manifest.integrityStatus}".`);
    }
    for (const err of manifest.importErrors ?? []) {
      if (!manifestWarnings.includes(err)) manifestWarnings.push(err);
    }
  }
  const hasUnprocessedFiles =
    !manifest ||
    manifest.integrityStatus !== "verified" ||
    failedCount > 0 ||
    indexedCount < importedCount ||
    (manifest.importErrors?.length ?? 0) > 0;

  if (env.NODE_ENV === "test" && !options.runAnalysisInTest) {
    const finalStatus: AnalysisJobStatus = hasUnprocessedFiles ? "PARTIALLY_COMPLETED" : "COMPLETED";
    await updateJobStage(
      jobId,
      finalStatus,
      100,
      hasUnprocessedFiles
        ? "Analysis finished partially because some eligible files remained unprocessed"
        : "Import, verification, architecture discovery, and static analysis complete",
      { ANALYZING: { status: "completed", message: "Static & structural analysis complete" } },
      { generation, ...(manifestWarnings.length > 0 ? { warnings: manifestWarnings } : {}) }
    );
    publishStatus(projectId, "ready", {
      jobStatus: finalStatus,
      progressPercent: 100,
      message: hasUnprocessedFiles
        ? manifestWarnings[0] ?? "Some eligible files remained unprocessed."
        : "Project import and analysis complete"
    });
    return;
  }

  const project = await getOwnedProject(projectId, ownerId);
  const goal =
    "Comprehensive full-repository engineering audit across security, code quality, architecture, performance, APIs, database models, testing, and documentation.";
  try {
    const result = await runEngineeringAnalysis({
      project,
      ownerId,
      goal,
      signal
    });
    await persistEngineeringAnalysisResult({
      ownerId,
      projectId: project._id,
      goal,
      result
    });
    const report = await generateEngineeringReport(projectId, ownerId, {
      reportType: "project_health"
    }).catch(() => null);

    const hasAiFailures = result.failures.length > 0 || result.status === "partial" || result.status === "failed";
    const isIncomplete = hasAiFailures || hasUnprocessedFiles;
    const finalJobStatus: AnalysisJobStatus = isIncomplete ? "PARTIALLY_COMPLETED" : "COMPLETED";
    const warnings = [
      ...manifestWarnings,
      ...result.failures.map((f) => `${f.agent}: ${f.message}`)
    ];

    await updateJobStage(
      jobId,
      finalJobStatus,
      100,
      isIncomplete
        ? hasUnprocessedFiles
          ? "Analysis finished partially: some eligible source files failed or remained unprocessed"
          : "Analysis completed with partial AI coverage (deterministic findings preserved)"
        : "Full import and AI engineering analysis complete",
      {
        ANALYZING: {
          status: "completed",
          message: `${result.issues.length} AI finding(s) verified across ${result.selectedAgents.length} specialist(s)`
        }
      },
      {
        generation,
        analysisRunId: result.runId,
        ...(report ? { reportId: report.reportId } : {}),
        ...(warnings.length > 0 ? { warnings } : {})
      }
    );
    publishStatus(projectId, "ready", {
      jobStatus: finalJobStatus,
      progressPercent: 100,
      analysisRunId: result.runId,
      reportId: report?.reportId,
      message: isIncomplete
        ? warnings[0] ?? "Project indexed and partially analyzed. Check warnings or retry AI analysis."
        : `Analysis complete (${result.issues.length} AI findings verified).`
    });
  } catch (error) {
    if (signal.aborted && !error?.toString().includes("exceeded its time limit")) {
      if (!(error instanceof AppError && error.code === "ANALYSIS_CANCELLED_OR_TIMED_OUT")) {
        throw new AppError(409, "Repository import and analysis was cancelled", "IMPORT_CANCELLED");
      }
      await updateJobStage(jobId, "CANCELLED", 0, "Pipeline cancelled by user", {}, {
        generation,
        failure: { code: "IMPORT_CANCELLED", message: "Pipeline cancelled by user" }
      }).catch(() => undefined);
      publishStatus(projectId, "ready", {
        jobStatus: "CANCELLED",
        progressPercent: 0,
        message: "Pipeline cancelled by user"
      });
      return;
    }
    const warning = error instanceof AppError
      ? error.message
      : "AI multi-agent analysis could not complete; static analysis and code intelligence remain available.";
    console.warn("Automatic AI analysis finished partially", {
      projectId,
      errorType: error instanceof Error ? error.name : "UnknownError",
      errorCode: error instanceof AppError ? error.code : undefined,
      errorMessage: error instanceof AppError ? error.message : undefined
    });
    const fallbackReport = await generateEngineeringReport(projectId, ownerId, {
      reportType: "project_health"
    }).catch(() => null);
    const warnings = [...manifestWarnings, warning];
    await updateJobStage(
      jobId,
      "PARTIALLY_COMPLETED",
      100,
      "Import & static analysis complete; AI analysis finished partially",
      { ANALYZING: { status: "failed", message: warning } },
      {
        generation,
        warnings,
        ...(fallbackReport ? { reportId: fallbackReport.reportId } : {})
      }
    );
    publishStatus(projectId, "ready", {
      jobStatus: "PARTIALLY_COMPLETED",
      progressPercent: 100,
      reportId: fallbackReport?.reportId,
      message: warning
    });
  }
};

export const startRepositoryImport = async (
  projectId: string,
  ownerId: string,
  options: { runAnalysisInTest?: boolean } = {}
) => {
  const project = await getOwnedProject(projectId, ownerId);
  if (!project.repositoryUrl) {
    throw new AppError(400, "Add a GitHub repository URL before importing", "REPOSITORY_URL_REQUIRED");
  }
  const repositoryUrl = project.repositoryUrl;
  const claimed = await Project.updateOne(
    {
      _id: projectId,
      ownerId,
      indexingStatus: { $nin: activeImportStatuses }
    },
    { $set: { indexingStatus: "validating" }, $unset: { indexingError: 1 } }
  );
  if (claimed.modifiedCount !== 1) {
    throw new AppError(409, "Project indexing is already in progress", "INDEXING_IN_PROGRESS");
  }

  const jobId = randomUUID();
  await AnalysisJob.create({
    jobId,
    ownerId,
    projectId,
    sourceType: "github",
    revisionKey: `${projectId}:github:${repositoryUrl}`,
    status: "IMPORTING",
    currentStage: "Validating and fetching GitHub repository",
    progressPercent: 10,
    stages: defaultJobStages(),
    startedAt: new Date()
  });

  const previous = importControllers.get(projectId);
  previous?.abort();
  const controller = new AbortController();
  importControllers.set(projectId, controller);
  publishStatus(projectId, "validating", {
    jobStatus: "IMPORTING",
    progressPercent: 10,
    message: "Validating GitHub repository URL"
  });

  const runImport = async () => {
    let statusQueue: Promise<unknown> = Promise.resolve();
    const enqueueStageUpdate = (stage: ImportStatus) => {
      if (controller.signal.aborted) return;
      const stageMap: Record<string, { jobStatus: AnalysisJobStatus; pct: number }> = {
        validating: { jobStatus: "IMPORTING", pct: 15 },
        cloning: { jobStatus: "IMPORTING", pct: 25 },
        discovering: { jobStatus: "DISCOVERING", pct: 45 },
        indexing: { jobStatus: "INDEXING", pct: 60 },
        analyzing: { jobStatus: "ANALYZING", pct: 75 }
      };
      const meta = stageMap[stage] ?? { jobStatus: "INDEXING", pct: 50 };
      publishStatus(projectId, stage, {
        jobStatus: meta.jobStatus,
        progressPercent: meta.pct
      });
      statusQueue = statusQueue
        .then(async () => {
          await Project.updateOne(
            { _id: projectId, ownerId, indexingStatus: { $in: inFlightStatuses } },
            { $set: { indexingStatus: stage } }
          );
          await updateJobStage(
            jobId,
            meta.jobStatus,
            meta.pct,
            `Pipeline stage: ${stage}`,
            stage === "discovering"
              ? { IMPORTING: { status: "completed" }, VERIFYING: { status: "completed" }, DISCOVERING: { status: "running" } }
              : stage === "indexing"
                ? {
                  IMPORTING: { status: "completed" },
                  VERIFYING: { status: "completed" },
                  DISCOVERING: { status: "completed" },
                  INDEXING: { status: "running" }
                }
                : stage === "analyzing"
                  ? {
                    IMPORTING: { status: "completed" },
                    VERIFYING: { status: "completed" },
                    DISCOVERING: { status: "completed" },
                    INDEXING: { status: "completed" },
                    ANALYZING: { status: "running" }
                  }
                  : { IMPORTING: { status: "running" } }
          );
        })
        .catch(() => undefined);
    };
    try {
      const files = await fetchPublicGitHubRepositoryFiles(
        repositoryUrl,
        enqueueStageUpdate,
        controller.signal
      );
      const discovery = getDiscoveryForFiles(files);
      enqueueStageUpdate("indexing");
      await statusQueue;
      const indexResult = await indexProjectFiles(projectId, ownerId, files, {
        alreadyClaimed: true,
        sourceType: "github",
        discovery,
        signal: controller.signal,
        onStatus: enqueueStageUpdate
      });
      await statusQueue;
      await runPostIndexAnalysis(
        projectId,
        ownerId,
        jobId,
        indexResult.generation,
        controller.signal,
        options
      );
    } catch (error) {
      await statusQueue;
      const cancelled = error instanceof AppError && error.code === "IMPORT_CANCELLED";
      const importError = error instanceof AppError
        ? error.message
        : "Repository import failed unexpectedly. Check the API logs and retry.";
      const currentProject = await Project.findOne({
        _id: projectId,
        ownerId,
        indexingStatus: { $in: inFlightStatuses }
      }).select("activeGeneration");
      if (currentProject) {
        const nextStatus = cancelled
          ? "cancelled"
          : currentProject.activeGeneration > 0 ? "ready" : "failed";
        await Project.updateOne(
          {
            _id: projectId,
            ownerId,
            indexingStatus: { $in: inFlightStatuses }
          },
          {
            $set: {
              indexingStatus: nextStatus,
              indexingError: importError
            }
          }
        );
        await updateJobStage(
          jobId,
          cancelled ? "CANCELLED" : "FAILED",
          cancelled ? 0 : 0,
          cancelled ? "Import cancelled" : importError,
          {},
          {
            failure: {
              code: error instanceof AppError ? error.code : "IMPORT_FAILED",
              message: importError
            }
          }
        );
        publishStatus(projectId, nextStatus, {
          jobStatus: cancelled ? "CANCELLED" : "FAILED",
          progressPercent: 0,
          error: cancelled ? undefined : importError
        });
      }
      if (!cancelled) {
        console.error("GitHub repository import failed", {
          projectId,
          errorType: error instanceof Error ? error.name : "UnknownError"
        });
      }
    } finally {
      if (importControllers.get(projectId) === controller) {
        importControllers.delete(projectId);
      }
    }
  };

  void runImport().catch((error: unknown) => {
    console.error("Could not finalize GitHub repository import", {
      projectId,
      errorType: error instanceof Error ? error.name : "UnknownError"
    });
  });

  return { status: "indexing" as const, jobId };
};

export const startZipImport = async (
  projectId: string,
  ownerId: string,
  archiveBuffer: Buffer,
  options: { runAnalysisInTest?: boolean } = {}
) => {
  const project = await getOwnedProject(projectId, ownerId);
  const claimed = await Project.updateOne(
    {
      _id: projectId,
      ownerId,
      indexingStatus: { $nin: activeImportStatuses }
    },
    { $set: { indexingStatus: "validating" }, $unset: { indexingError: 1 } }
  );
  if (claimed.modifiedCount !== 1) {
    throw new AppError(409, "Project indexing is already in progress", "INDEXING_IN_PROGRESS");
  }

  let discovery: ReturnType<typeof extractZipArchiveFiles>;
  const jobId = randomUUID();
  try {
    discovery = extractZipArchiveFiles(archiveBuffer);
    await AnalysisJob.create({
      jobId,
      ownerId,
      projectId,
      sourceType: "zip",
      revisionKey: `${projectId}:zip:${Date.now()}`,
      status: "VERIFYING",
      currentStage: `Extracted ${discovery.files.length} files from ZIP archive`,
      progressPercent: 35,
      stages: defaultJobStages(),
      startedAt: new Date()
    });
  } catch (error) {
    const importError = error instanceof AppError
      ? error.message
      : "Failed to process ZIP archive.";
    const rollbackStatus = project.activeGeneration > 0 ? "ready" : "failed";
    await Project.updateOne(
      { _id: projectId, ownerId, indexingStatus: "validating" },
      { $set: { indexingStatus: rollbackStatus, indexingError: importError } }
    ).catch(() => undefined);
    throw error;
  }

  const previous = importControllers.get(projectId);
  previous?.abort();
  const controller = new AbortController();
  importControllers.set(projectId, controller);

  const runZipPipeline = async () => {
    try {
      await updateJobStage(
        jobId,
        "INDEXING",
        60,
        `Indexing ${discovery.files.length} extracted source files`,
        {
          IMPORTING: { status: "completed" },
          VERIFYING: { status: "completed" },
          DISCOVERING: { status: "completed" },
          INDEXING: { status: "running" }
        }
      );
      await Project.updateOne(
        { _id: projectId, ownerId, indexingStatus: { $in: inFlightStatuses } },
        { $set: { indexingStatus: "indexing" } }
      );
      publishStatus(projectId, "indexing", {
        jobStatus: "INDEXING",
        progressPercent: 60,
        message: `Indexing ${discovery.files.length} extracted source files`
      });
      const indexResult = await indexProjectFiles(projectId, ownerId, discovery.files, {
        alreadyClaimed: true,
        sourceType: "zip",
        discovery,
        signal: controller.signal
      });
      await runPostIndexAnalysis(
        projectId,
        ownerId,
        jobId,
        indexResult.generation,
        controller.signal,
        options
      );
    } catch (error) {
      const cancelled = error instanceof AppError && error.code === "IMPORT_CANCELLED";
      const importError = error instanceof AppError
        ? error.message
        : "ZIP import failed unexpectedly.";
      const currentProject = await Project.findOne({
        _id: projectId,
        ownerId,
        indexingStatus: { $in: inFlightStatuses }
      }).select("activeGeneration");
      if (currentProject) {
        await Project.updateOne(
          { _id: projectId, ownerId },
          {
            $set: {
              indexingStatus: cancelled ? "cancelled" : currentProject.activeGeneration > 0 ? "ready" : "failed",
              indexingError: importError
            }
          }
        );
      }
      await updateJobStage(jobId, cancelled ? "CANCELLED" : "FAILED", 0, importError, {}, {
        failure: { code: error instanceof AppError ? error.code : "ZIP_IMPORT_FAILED", message: importError }
      });
      publishStatus(projectId, cancelled ? "cancelled" : "failed", {
        jobStatus: cancelled ? "CANCELLED" : "FAILED",
        progressPercent: 0,
        error: cancelled ? undefined : importError
      });
    } finally {
      if (importControllers.get(projectId) === controller) {
        importControllers.delete(projectId);
      }
    }
  };

  void runZipPipeline().catch((error: unknown) => {
    console.error("Could not finalize ZIP import", {
      projectId,
      errorType: error instanceof Error ? error.name : "UnknownError"
    });
  });

  return {
    status: "indexing" as const,
    jobId,
    filesDiscovered: discovery.totalDiscovered,
    filesEligible: discovery.files.length
  };
};

export const queueAutoAnalysisJob = async (
  projectId: string,
  ownerId: string,
  sourceType: "github" | "zip" | "folder" | "files",
  generation: number,
  options: { runAnalysisInTest?: boolean } = {}
) => {
  const existing = await AnalysisJob.findOne({
    projectId,
    ownerId,
    status: { $in: activeJobStatuses }
  }).lean();
  if (existing) return existing.jobId;

  const jobId = randomUUID();
  await AnalysisJob.create({
    jobId,
    ownerId,
    projectId,
    generation,
    sourceType,
    revisionKey: `${projectId}:${sourceType}:gen:${generation}`,
    status: "ANALYZING",
    currentStage: "Running comprehensive AI engineering analysis",
    progressPercent: 80,
    stages: [
      { name: "QUEUED", status: "completed", updatedAt: new Date() },
      { name: "IMPORTING", status: "completed", updatedAt: new Date() },
      { name: "VERIFYING", status: "completed", updatedAt: new Date() },
      { name: "DISCOVERING", status: "completed", updatedAt: new Date() },
      { name: "INDEXING", status: "completed", updatedAt: new Date() },
      { name: "ANALYZING", status: "running", updatedAt: new Date() }
    ],
    startedAt: new Date()
  });
  const controller = new AbortController();
  importControllers.set(projectId, controller);
  void runPostIndexAnalysis(projectId, ownerId, jobId, generation, controller.signal, options)
    .catch(async (error: unknown) => {
      const cancelled = error instanceof AppError && error.code === "IMPORT_CANCELLED";
      const message = error instanceof AppError
        ? error.message
        : "Automatic analysis failed unexpectedly.";
      await updateJobStage(
        jobId,
        cancelled ? "CANCELLED" : "FAILED",
        0,
        cancelled ? "Analysis cancelled by user" : message,
        { ANALYZING: { status: cancelled ? "skipped" : "failed", message } },
        {
          generation,
          failure: {
            code: error instanceof AppError ? error.code : "AUTO_ANALYSIS_FAILED",
            message
          }
        }
      ).catch(() => undefined);
      publishStatus(projectId, "ready", {
        jobStatus: cancelled ? "CANCELLED" : "FAILED",
        progressPercent: 0,
        ...(cancelled ? {} : { error: message })
      });
    })
    .finally(() => {
      if (importControllers.get(projectId) === controller) {
        importControllers.delete(projectId);
      }
    });
  return jobId;
};

export const abortProjectImportController = (projectId: string) => {
  const controller = importControllers.get(projectId);
  if (controller) {
    controller.abort();
    importControllers.delete(projectId);
  }
};

export const cancelRepositoryImport = async (projectId: string, ownerId: string) => {
  await getOwnedProject(projectId, ownerId);
  const controller = importControllers.get(projectId);
  controller?.abort();
  const updated = await Project.findOneAndUpdate(
    {
      _id: projectId,
      ownerId,
      indexingStatus: { $in: inFlightStatuses }
    },
    {
      $set: {
        indexingStatus: "cancelled",
        indexingError: "Repository import was cancelled"
      }
    },
    { new: true }
  );
  const activeJob = await AnalysisJob.findOneAndUpdate(
    { projectId, ownerId, status: { $in: activeJobStatuses } },
    {
      $set: {
        status: "CANCELLED",
        currentStage: "Cancelled by user",
        completedAt: new Date()
      }
    },
    { new: true }
  );
  if (!updated && !activeJob) {
    throw new AppError(409, "No repository import is in progress", "IMPORT_NOT_IN_PROGRESS");
  }
  publishStatus(projectId, updated ? "cancelled" : "ready", {
    jobStatus: "CANCELLED",
    progressPercent: 0
  });
  return {
    id: projectId,
    indexingStatus: updated?.indexingStatus ?? "ready",
    indexingError: updated?.indexingError
  };
};

export const getProjectManifestAndJob = async (projectId: string, ownerId: string) => {
  const project = await getOwnedProject(projectId, ownerId);
  const [manifest, latestJob] = await Promise.all([
    project.activeGeneration > 0
      ? ImportManifest.findOne({ ownerId, projectId, generation: project.activeGeneration }).lean()
      : ImportManifest.findOne({ ownerId, projectId }).sort({ generation: -1 }).lean(),
    AnalysisJob.findOne({ ownerId, projectId }).sort({ createdAt: -1 }).lean()
  ]);
  return {
    manifest: manifest ? {
      generation: manifest.generation,
      sourceType: manifest.sourceType,
      repositoryUrl: manifest.repositoryUrl,
      branch: manifest.branch,
      subdirectory: manifest.subdirectory,
      commitSha: manifest.commitSha,
      integrityStatus: manifest.integrityStatus,
      counts: manifest.counts,
      detectedStack: manifest.detectedStack,
      entries: manifest.entries,
      importErrors: manifest.importErrors,
      createdAt: manifest.createdAt
    } : null,
    job: latestJob ? {
      jobId: latestJob.jobId,
      sourceType: latestJob.sourceType,
      generation: latestJob.generation,
      status: latestJob.status,
      currentStage: latestJob.currentStage,
      progressPercent: latestJob.progressPercent,
      stages: latestJob.stages,
      warnings: latestJob.warnings,
      failure: latestJob.failure,
      analysisRunId: latestJob.analysisRunId,
      reportId: latestJob.reportId,
      startedAt: latestJob.startedAt,
      completedAt: latestJob.completedAt,
      createdAt: latestJob.createdAt
    } : null
  };
};

export const retryProjectPipeline = async (projectId: string, ownerId: string) => {
  const project = await getOwnedProject(projectId, ownerId);
  const inProgress = await AnalysisJob.exists({
    projectId,
    ownerId,
    status: { $in: activeJobStatuses }
  });
  if (inProgress) {
    throw new AppError(409, "A pipeline job is already running for this project", "INDEXING_IN_PROGRESS");
  }
  if (project.activeGeneration > 0) {
    const jobId = await queueAutoAnalysisJob(
      projectId,
      ownerId,
      project.repositoryUrl ? "github" : "files",
      project.activeGeneration
    );
    return { mode: "analysis" as const, jobId };
  }
  if (project.repositoryUrl) {
    const res = await startRepositoryImport(projectId, ownerId);
    return { mode: "import" as const, jobId: res.jobId };
  }
  throw new AppError(400, "Upload project files or a ZIP archive before retrying", "RETRY_SOURCE_REQUIRED");
};
