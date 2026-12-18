import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { Project } from "../models/project.model.js";
import { CodeChunk } from "../models/code-chunk.model.js";
import { ProjectFile } from "../models/project-file.model.js";
import { ProjectArchitecture } from "../models/project-architecture.model.js";
import { ImportManifest } from "../models/import-manifest.model.js";
import { AnalysisJob } from "../models/analysis-job.model.js";
import { AnalysisRun } from "../models/analysis-run.model.js";
import { AIRequest } from "../models/ai-request.model.js";
import { EngineeringIssue } from "../models/engineering-issue.model.js";
import { EngineeringReport } from "../models/engineering-report.model.js";
import { FixProposal } from "../models/fix-proposal.model.js";
import { Mission } from "../models/mission.model.js";
import { MissionTask } from "../models/mission-task.model.js";
import { ProjectConversation } from "../models/project-conversation.model.js";
import { ProjectMessage } from "../models/project-message.model.js";
import { VerificationRun } from "../models/verification-run.model.js";
import { AppError } from "../utils/app-error.js";
import {
  classifyExclusionReason,
  normalizeRepositoryPath,
  prepareRepositoryFiles,
  type RepositoryDiscoveryResult,
  type RepositoryFileInput
} from "../utils/repository-input.js";
import { chunkSourceFile } from "./code-chunker.service.js";
import { embedChunks } from "./embedding.service.js";
import { analyzeProjectFiles } from "./project-architecture.service.js";
import { cleanupProjectWorktrees } from "./snapshot-sandbox.service.js";
import { runStaticAnalysis } from "./static-analyzer.service.js";
import { persistEngineeringAnalysisResult } from "./engineering-analysis.service.js";
import {
  canonicalGitHubRepositoryUrl,
  parsePublicGitHubRepositoryUrl
} from "./github-repository.service.js";

export const activeImportStatuses = [
  "validating",
  "discovering",
  "cloning",
  "indexing",
  "analyzing"
] as const;

export const recoverableImportStatuses = [...activeImportStatuses];

export type ProjectDocument = Awaited<ReturnType<typeof getOwnedProject>>;
export interface VectorSearchFilters {
  fileId?: string;
  filePath?: string;
  language?: string;
}

const stableFileId = (projectId: string, filePath: string) =>
  createHash("sha256").update(`${projectId}:${filePath}`).digest("hex");

export const getOwnedProject = async (projectId: string, ownerId: string) => {
  const project = await Project.findOne({ _id: projectId, ownerId });
  if (!project) {
    throw new AppError(404, "Project not found", "PROJECT_NOT_FOUND");
  }
  return project;
};

export const createProject = (ownerId: string, input: { name?: string; repositoryUrl?: string }) => {
  let name = input.name?.trim();
  let repositoryUrl: string | undefined;
  if (input.repositoryUrl) {
    const parsed = parsePublicGitHubRepositoryUrl(input.repositoryUrl);
    repositoryUrl = canonicalGitHubRepositoryUrl(input.repositoryUrl);
    if (!name) {
      name = parsed.repository.replace(/[-_]+/g, " ");
    }
  }
  if (!name) {
    throw new AppError(400, "Project name is required", "INVALID_PROJECT_NAME");
  }
  return Project.create({
    ownerId,
    name,
    repositoryUrl,
    indexingStatus: repositoryUrl ? "pending" : "empty"
  });
};

export const listProjects = (ownerId: string) =>
  Project.find({ ownerId })
    .select("name repositoryUrl indexingStatus indexingError createdAt updatedAt")
    .sort({ updatedAt: -1 })
    .lean();

export const recoverInterruptedProjectIndexing = async () => {
  const interruptedMessage = "Indexing was interrupted by an API restart. Retry the import.";
  const interruptedStatuses = [...recoverableImportStatuses];
  await Promise.all([
    Project.updateMany(
      { indexingStatus: { $in: interruptedStatuses }, activeGeneration: 0 },
      { $set: { indexingStatus: "failed", indexingError: interruptedMessage } }
    ),
    Project.updateMany(
      { indexingStatus: { $in: interruptedStatuses }, activeGeneration: { $gt: 0 } },
      { $set: { indexingStatus: "ready", indexingError: interruptedMessage } }
    ),
    AnalysisJob.updateMany(
      { status: { $in: ["QUEUED", "IMPORTING", "VERIFYING", "DISCOVERING", "INDEXING", "ANALYZING"] } },
      {
        $set: {
          status: "FAILED",
          currentStage: "Interrupted by API restart",
          completedAt: new Date(),
          failure: {
            code: "JOB_INTERRUPTED",
            message: "The API restarted before this import and analysis job completed. Retry the job."
          }
        }
      }
    )
  ]);
};

export const indexProjectFiles = async (
  projectId: string,
  ownerId: string,
  inputFiles: RepositoryFileInput[],
  options: {
    incremental?: boolean;
    deletedPaths?: string[];
    alreadyClaimed?: boolean;
    sourceType?: "github" | "zip" | "folder" | "files";
    discovery?: Partial<RepositoryDiscoveryResult>;
    onStatus?: (stage: "indexing" | "analyzing") => void;
    signal?: AbortSignal;
  } = {}
) => {
  if (options.signal?.aborted) {
    throw new AppError(409, "Repository import was cancelled", "IMPORT_CANCELLED");
  }
  const safeFiles = inputFiles.length > 0
    ? prepareRepositoryFiles(inputFiles)
    : options.incremental && (options.deletedPaths?.length ?? 0) > 0
      ? []
      : prepareRepositoryFiles(inputFiles);
  const project = await Project.findOneAndUpdate(
    {
      _id: projectId,
      ownerId,
      indexingStatus: options.alreadyClaimed
        ? { $in: ["pending", ...activeImportStatuses] }
        : { $nin: activeImportStatuses }
    },
    {
      $inc: { generationCounter: 1 },
      $set: { indexingStatus: "indexing" },
      $unset: { indexingError: 1 }
    },
    { new: true }
  );
  if (!project) {
    if (!await Project.exists({ _id: projectId, ownerId })) {
      throw new AppError(404, "Project not found", "PROJECT_NOT_FOUND");
    }
    throw new AppError(409, "Project indexing is already in progress", "INDEXING_IN_PROGRESS");
  }

  const generation = project.generationCounter;
  const previousGeneration = project.activeGeneration;
  options.onStatus?.("indexing");
  try {
    const previousFiles = previousGeneration > 0
      ? await ProjectFile.find({ ownerId, projectId, generation: previousGeneration }).lean()
      : [];
    const previousByPath = new Map(previousFiles.map((file) => [file.filePath, file]));
    const deletedPaths = new Set((options.deletedPaths ?? []).map(normalizeRepositoryPath));
    const nextByPath = new Map<string, { path: string; content: string; fileId: string; contentHash: string }>();

    if (options.incremental) {
      for (const previous of previousFiles) {
        if (!deletedPaths.has(previous.filePath)) {
          nextByPath.set(previous.filePath, {
            path: previous.filePath,
            content: previous.content,
            fileId: previous.fileId || stableFileId(projectId, previous.filePath),
            contentHash: previous.contentHash
          });
        }
      }
    }

    for (const file of safeFiles) {
      const fileId = stableFileId(projectId, file.path);
      const contentHash = createHash("sha256").update(file.content).digest("hex");
      nextByPath.set(file.path, { ...file, fileId, contentHash });
    }
    for (const deletedPath of deletedPaths) nextByPath.delete(deletedPath);

    const nextFiles = [...nextByPath.values()].sort((left, right) => left.path.localeCompare(right.path));
    if (nextFiles.length === 0) {
      throw new AppError(400, "The supplied files contain no indexable text", "EMPTY_CODEBASE");
    }
    const unchangedFiles = nextFiles.filter((file) =>
      Boolean(previousByPath.get(file.path)?.fileId) &&
      previousByPath.get(file.path)?.contentHash === file.contentHash
    );
    const unchangedFileIds = new Set(unchangedFiles.map((file) => file.fileId));
    const changedFiles = nextFiles.filter((file) => !unchangedFileIds.has(file.fileId));
    const changedChunks = changedFiles.flatMap((file) => chunkSourceFile(file.path, file.content).map((chunk, index) => ({
      ...chunk,
      fileId: file.fileId,
      chunkId: `${file.fileId}:${index}`
    })));

    const carriedChunks = unchangedFileIds.size > 0
      ? await CodeChunk.find({
        ownerId,
        projectId,
        generation: previousGeneration,
        fileId: { $in: [...unchangedFileIds] }
      }).select("+embedding").lean()
      : [];
    if (options.signal?.aborted) {
      throw new AppError(409, "Repository import was cancelled", "IMPORT_CANCELLED");
    }
    const vectors = changedChunks.length > 0 ? await embedChunks(changedChunks) : [];
    if (vectors.length !== changedChunks.length) {
      throw new AppError(502, "Embedding model returned an invalid response", "INVALID_EMBEDDING_RESPONSE");
    }
    const newChunkDocs = changedChunks.map((chunk, index) => ({
      ownerId,
      projectId,
      generation,
      fileId: chunk.fileId,
      filePath: chunk.filePath,
      chunkId: chunk.chunkId,
      language: chunk.language,
      symbolContext: chunk.symbolContext,
      lineStart: chunk.startLine,
      lineEnd: chunk.endLine,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      content: chunk.content,
      embedding: vectors[index],
      metadata: {
        sourceHash: createHash("sha256").update(chunk.content).digest("hex"),
        indexedAt: new Date()
      }
    }));
    const copiedChunkDocs = carriedChunks.map((chunk) => ({
      ownerId,
      projectId,
      generation,
      fileId: chunk.fileId,
      filePath: chunk.filePath,
      chunkId: chunk.chunkId,
      language: chunk.language,
      symbolContext: chunk.symbolContext,
      lineStart: chunk.lineStart,
      lineEnd: chunk.lineEnd,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      content: chunk.content,
      embedding: chunk.embedding,
      metadata: chunk.metadata
    }));
    const allChunkDocs = [...copiedChunkDocs, ...newChunkDocs];
    if (allChunkDocs.length === 0) {
      throw new AppError(400, "The supplied files contain no indexable text", "EMPTY_CODEBASE");
    }
    await CodeChunk.insertMany(allChunkDocs, { ordered: true });

    const safeNextFiles = nextFiles.map(({ path, content }) => ({ path, content }));
    const architecture = analyzeProjectFiles(safeNextFiles);
    options.onStatus?.("analyzing");
    await ProjectFile.insertMany(nextFiles.map((file, index) => ({
      ownerId,
      projectId,
      generation,
      fileId: file.fileId,
      ...architecture.files[index],
      content: file.content
    })), { ordered: true });
    await ProjectArchitecture.create({
      ownerId,
      projectId,
      generation,
      nodes: architecture.nodes,
      relationships: architecture.relationships,
      summary: architecture.summary
    });

    // Verify stored files & chunks match the expected indexed file count and persist the ImportManifest
    const [storedFileIds, storedChunkFileIds] = await Promise.all([
      ProjectFile.distinct("fileId", { ownerId, projectId, generation }),
      CodeChunk.distinct("fileId", { ownerId, projectId, generation })
    ]);
    const storedFileSet = new Set(storedFileIds.map(String));
    const storedChunkSet = new Set(storedChunkFileIds.map(String));
    const fileMap = new Map(nextFiles.map((file, idx) => [
      file.path,
      {
        sizeBytes: architecture.files[idx]?.sizeBytes ?? Buffer.byteLength(file.content, "utf8"),
        fileType: architecture.files[idx]?.language ?? "text",
        contentHash: file.contentHash
      }
    ]));

    const discoveredEntries = options.discovery?.manifestEntries;
    const rawManifestEntries = discoveredEntries && discoveredEntries.length > 0
      ? discoveredEntries.map((entry) => {
        const stored = fileMap.get(entry.filePath);
        return {
          filePath: entry.filePath,
          sizeBytes: stored?.sizeBytes ?? entry.sizeBytes,
          fileType: stored?.fileType ?? (path.posix.extname(entry.filePath).slice(1) || "unknown"),
          ...(stored?.contentHash ? { contentHash: stored.contentHash } : {}),
          status: entry.status,
          ...(entry.reason ? { reason: entry.reason } : {})
        };
      })
      : [
        ...inputFiles.flatMap((raw) => {
          try {
            const norm = normalizeRepositoryPath(raw.path);
            const reason = classifyExclusionReason(norm);
            if (!reason) return [];
            return [{
              filePath: norm,
              sizeBytes: Buffer.byteLength(raw.content, "utf8"),
              fileType: path.posix.extname(norm).slice(1) || "unknown",
              status: "excluded" as const,
              reason
            }];
          } catch {
            return [];
          }
        }),
        ...nextFiles.map((file, idx) => ({
          filePath: file.path,
          sizeBytes: architecture.files[idx]?.sizeBytes ?? Buffer.byteLength(file.content, "utf8"),
          fileType: architecture.files[idx]?.language ?? "text",
          contentHash: file.contentHash,
          status: "indexed" as const
        }))
      ];

    const statusRank: Record<"failed" | "indexed" | "excluded", number> = {
      failed: 0,
      indexed: 1,
      excluded: 2
    };
    const excludedCount = rawManifestEntries.filter((e) => e.status === "excluded").length;
    const failedCount = rawManifestEntries.filter((e) => e.status === "failed").length;
    const manifestEntries = [...rawManifestEntries]
      .sort((a, b) => statusRank[a.status] - statusRank[b.status] || a.filePath.localeCompare(b.filePath))
      .slice(0, 1_500);

    const unstoredFiles = nextFiles.filter((file) => !storedFileSet.has(file.fileId));
    const unchunkedFiles = nextFiles.filter(
      (file) => file.content.trim().length > 0 && !storedChunkSet.has(file.fileId)
    );
    const verifiedIndexedCount = nextFiles.filter(
      (file) =>
        storedFileSet.has(file.fileId) &&
        (file.content.trim().length === 0 || storedChunkSet.has(file.fileId))
    ).length;

    const totalDiscovered = Math.max(
      options.discovery?.totalDiscovered ?? (nextFiles.length + excludedCount + failedCount),
      nextFiles.length
    );
    const integrityVerified =
      unstoredFiles.length === 0 &&
      unchunkedFiles.length === 0 &&
      failedCount === 0 &&
      nextFiles.length > 0;
    const importErrors: string[] = [];
    if (unstoredFiles.length > 0) {
      importErrors.push(
        `Missing stored file records for ${unstoredFiles.length} file(s): ${unstoredFiles.slice(0, 10).map((f) => f.path).join(", ")}`
      );
    }
    if (unchunkedFiles.length > 0) {
      importErrors.push(
        `Missing indexed vector chunks for ${unchunkedFiles.length} file(s): ${unchunkedFiles.slice(0, 10).map((f) => f.path).join(", ")}`
      );
    }
    if (failedCount > 0) {
      const failedPaths = rawManifestEntries
        .filter((entry) => entry.status === "failed")
        .slice(0, 10)
        .map((entry) => entry.filePath);
      importErrors.push(
        `${failedCount} eligible file(s) failed during import: ${failedPaths.join(", ")}`
      );
    }

    await ImportManifest.findOneAndUpdate(
      { ownerId, projectId, generation },
      {
        $set: {
          sourceType: options.sourceType ?? (project.repositoryUrl ? "github" : "files"),
          ...(project.repositoryUrl ? { repositoryUrl: project.repositoryUrl } : {}),
          ...(options.discovery?.resolvedBranch ? { branch: options.discovery.resolvedBranch } : {}),
          ...(options.discovery?.subdirectory ? { subdirectory: options.discovery.subdirectory } : {}),
          ...(options.discovery?.commitSha ? { commitSha: options.discovery.commitSha } : {}),
          integrityStatus: integrityVerified ? "verified" : verifiedIndexedCount > 0 ? "partial" : "failed",
          counts: {
            totalDiscovered,
            importedCount: nextFiles.length,
            parsedCount: architecture.files.length,
            indexedCount: verifiedIndexedCount,
            excludedCount,
            failedCount
          },
          detectedStack: {
            languages: architecture.stack.languages,
            frameworks: architecture.stack.frameworks,
            services: architecture.stack.services,
            workspaces: architecture.stack.workspaces,
            hasTests: architecture.stack.hasTests,
            hasDocs: architecture.stack.hasDocs
          },
          entries: manifestEntries,
          importErrors
        }
      },
      { upsert: true }
    );

    // Deterministic static security, code-quality, testing, and documentation analysis
    const staticRunId = `static-${randomUUID()}`;
    const staticIssues = runStaticAnalysis(safeNextFiles, architecture.stack, staticRunId);
    if (staticIssues.length > 0) {
      const severityCounts = staticIssues.reduce<Record<string, number>>((acc, issue) => {
        acc[issue.severity] = (acc[issue.severity] ?? 0) + 1;
        return acc;
      }, {});
      const affectedAgents = [...new Set(staticIssues.map((issue) => issue.agent))];
      await persistEngineeringAnalysisResult({
        ownerId,
        projectId: project._id,
        goal: "Deterministic static security, quality, testing, and documentation checks",
        result: {
          runId: staticRunId,
          status: "completed",
          selectedAgents: affectedAgents,
          issues: staticIssues,
          failures: [],
          activities: [{
            agent: "static_analyzer",
            status: "completed",
            summary: `Deterministic static analyzer found ${staticIssues.length} verified issue(s).`
          }],
          summaries: {
            static_analyzer: `${staticIssues.length} deterministic finding(s) verified against indexed source.`
          },
          report: {
            summary: `Deterministic static inspection verified ${staticIssues.length} finding(s) across ${nextFiles.length} indexed files.`,
            issueCount: staticIssues.length,
            severityCounts
          },
          durationMs: 1,
          model: "deterministic-static-analyzer"
        }
      });
    }

    const activated = await Project.updateOne(
      { _id: projectId, ownerId, generationCounter: generation },
      {
        $set: { activeGeneration: generation, indexingStatus: "ready" },
        $unset: { indexingError: 1 }
      }
    );
    if (activated.modifiedCount !== 1) {
      throw new AppError(409, "A newer indexing run superseded this one", "INDEXING_SUPERSEDED");
    }
    await CodeChunk.deleteMany({
      ownerId,
      projectId,
      generation: { $lt: generation }
    }).catch((error: unknown) => {
      console.error("Could not remove stale project code chunks", {
        projectId,
        errorType: error instanceof Error ? error.name : "UnknownError"
      });
    });
    await Promise.all([
      ProjectFile.deleteMany({ ownerId, projectId, generation: { $lt: generation } }),
      ProjectArchitecture.deleteMany({ ownerId, projectId, generation: { $lt: generation } })
    ]).catch((error: unknown) => {
      console.error("Could not remove stale project architecture metadata", {
        projectId,
        errorType: error instanceof Error ? error.name : "UnknownError"
      });
    });
    return {
      generation,
      filesIndexed: nextFiles.length,
      changedFilesIndexed: changedFiles.length,
      unchangedFilesReused: unchangedFiles.length,
      chunksIndexed: allChunkDocs.length,
      chunksEmbedded: changedChunks.length,
      architectureNodes: architecture.nodes.length,
      architectureRelationships: architecture.relationships.length,
      integrityVerified,
      staticIssuesFound: staticIssues.length,
      detectedStack: architecture.stack
    };
  } catch (error) {
    const cancelled = error instanceof AppError && error.code === "IMPORT_CANCELLED";
    if (!cancelled) {
      await Project.updateOne(
        { _id: projectId, ownerId, generationCounter: generation },
        {
          $set: {
            indexingStatus: previousGeneration > 0 ? "ready" : "failed",
            indexingError: error instanceof AppError
              ? error.message
              : "Indexing failed unexpectedly. Check the API logs and retry."
          }
        }
      );
    }
    await CodeChunk.deleteMany({ ownerId, projectId, generation }).catch((cleanupError: unknown) => {
      console.error("Could not remove incomplete project code chunks", {
        projectId,
        errorType: cleanupError instanceof Error ? cleanupError.name : "UnknownError"
      });
    });
    await Promise.all([
      ProjectFile.deleteMany({ ownerId, projectId, generation }),
      ProjectArchitecture.deleteMany({ ownerId, projectId, generation })
    ]).catch((cleanupError: unknown) => {
      console.error("Could not remove incomplete project architecture metadata", {
        projectId,
        errorType: cleanupError instanceof Error ? cleanupError.name : "UnknownError"
      });
    });
    throw error;
  }
};

export const deleteProjectVectors = async (projectId: string, ownerId: string) => {
  const project = await getOwnedProject(projectId, ownerId);
  await Project.updateOne(
    { _id: project._id, ownerId },
    {
      $inc: { generationCounter: 1 },
      $set: { activeGeneration: 0, indexingStatus: "empty" },
      $unset: { indexingError: 1 }
    }
  );
  const [chunksDeleted] = await Promise.all([
    CodeChunk.deleteMany({ ownerId, projectId }),
    ProjectFile.deleteMany({ ownerId, projectId }),
    ProjectArchitecture.deleteMany({ ownerId, projectId }),
    ImportManifest.deleteMany({ ownerId, projectId })
  ]);
  return { vectorsDeleted: chunksDeleted.deletedCount };
};

export const updateProject = async (
  projectId: string,
  ownerId: string,
  input: { name?: string; repositoryUrl?: string | null }
) => {
  const project = await getOwnedProject(projectId, ownerId);
  if (input.name !== undefined) {
    project.name = input.name.trim();
  }
  if (input.repositoryUrl !== undefined) {
    if (input.repositoryUrl === null || input.repositoryUrl.trim() === "") {
      project.repositoryUrl = undefined;
    } else {
      project.repositoryUrl = canonicalGitHubRepositoryUrl(input.repositoryUrl);
      if (project.indexingStatus === "empty") {
        project.indexingStatus = "pending";
      }
    }
  }
  await project.save();
  return project;
};

export const deleteProject = async (projectId: string, ownerId: string) => {
  const project = await getOwnedProject(projectId, ownerId);
  const activeMissions = await Mission.find({
    projectId: project._id,
    userId: ownerId,
    status: { $in: ["CREATED", "PLANNING", "RUNNING"] }
  }).select("_id").lean();

  await Promise.all([
    CodeChunk.deleteMany({ ownerId, projectId }),
    ProjectFile.deleteMany({ ownerId, projectId }),
    ProjectArchitecture.deleteMany({ ownerId, projectId }),
    ImportManifest.deleteMany({ ownerId, projectId }),
    AnalysisJob.deleteMany({ ownerId, projectId }),
    AIRequest.deleteMany({ ownerId, projectId: project._id }),
    AnalysisRun.deleteMany({ ownerId, projectId: project._id }),
    EngineeringIssue.deleteMany({ ownerId, projectId: project._id }),
    EngineeringReport.deleteMany({ userId: ownerId, projectId: project._id }),
    FixProposal.deleteMany({ userId: ownerId, projectId: project._id }),
    Mission.deleteMany({ userId: ownerId, projectId: project._id }),
    MissionTask.deleteMany({ userId: ownerId, projectId: project._id }),
    ProjectConversation.deleteMany({ ownerId, projectId }),
    ProjectMessage.deleteMany({ ownerId, projectId }),
    VerificationRun.deleteMany({ userId: ownerId, projectId: project._id })
  ]);
  await Project.deleteOne({ _id: project._id, ownerId });
  await cleanupProjectWorktrees(String(project._id));
  return {
    deletedProjectId: String(project._id),
    cancelledMissionIds: activeMissions.map((m) => String(m._id))
  };
};
