import type { RequestHandler } from "express";
import { asyncHandler } from "../utils/async-handler.js";
import {
  createProjectSchema,
  indexFilesSchema,
  updateFilesSchema,
  updateProjectSchema
} from "../validators/project.validators.js";
import {
  createProject,
  deleteProject,
  deleteProjectVectors,
  getOwnedProject,
  indexProjectFiles,
  listProjects,
  updateProject
} from "../services/project.service.js";
import {
  abortProjectImportController,
  cancelRepositoryImport,
  getProjectManifestAndJob,
  queueAutoAnalysisJob,
  retryProjectPipeline,
  startRepositoryImport,
  startZipImport
} from "../services/project-import.service.js";
import { cancelMissionExecution } from "../services/mission.service.js";
import {
  compareProjectGitHubChanges,
  getProjectGitHubInsights,
  syncProjectGitHubRepository
} from "../services/github-intelligence.service.js";
import { AppError } from "../utils/app-error.js";
import { z } from "zod";

export const create: RequestHandler = asyncHandler(async (request, response) => {
  const input = createProjectSchema.parse(request.body);
  const project = await createProject(request.user!.id, input);
  response.status(201).json({
    data: {
      project: {
        id: String(project._id),
        name: project.name,
        repositoryUrl: project.repositoryUrl,
        indexingStatus: project.indexingStatus,
        indexingError: project.indexingError,
        createdAt: project.createdAt
      }
    }
  });
});

export const list: RequestHandler = asyncHandler(async (request, response) => {
  const projects = await listProjects(request.user!.id);
  response.status(200).json({
    data: {
      projects: projects.map((project) => ({
        id: String(project._id),
        name: project.name,
        repositoryUrl: project.repositoryUrl,
        indexingStatus: project.indexingStatus,
        indexingError: project.indexingError,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      }))
    }
  });
});

export const get: RequestHandler = asyncHandler(async (request, response) => {
  const project = await getOwnedProject(request.params.projectId, request.user!.id);
  response.status(200).json({
    data: {
      project: {
        id: String(project._id),
        name: project.name,
        repositoryUrl: project.repositoryUrl,
        indexingStatus: project.indexingStatus,
        indexingError: project.indexingError,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      }
    }
  });
});

export const index: RequestHandler = asyncHandler(async (request, response) => {
  const { files, autoAnalyze, sourceType } = indexFilesSchema.parse(request.body);
  const resolvedSourceType = sourceType ?? "files";
  const result = await indexProjectFiles(
    request.params.projectId,
    request.user!.id,
    files,
    { sourceType: resolvedSourceType }
  );
  let jobId: string | undefined;
  if (autoAnalyze) {
    jobId = await queueAutoAnalysisJob(
      request.params.projectId,
      request.user!.id,
      resolvedSourceType,
      result.generation
    );
  }
  response.status(200).json({ data: { ...result, ...(jobId ? { jobId } : {}) } });
});

export const importZip: RequestHandler = asyncHandler(async (request, response) => {
  if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
    throw new AppError(400, "Upload a valid ZIP archive body", "INVALID_ZIP_ARCHIVE");
  }
  const result = await startZipImport(
    request.params.projectId,
    request.user!.id,
    request.body
  );
  response.status(202).json({ data: result });
});

export const manifest: RequestHandler = asyncHandler(async (request, response) => {
  const result = await getProjectManifestAndJob(request.params.projectId, request.user!.id);
  response.status(200).json({ data: result });
});

export const retryJob: RequestHandler = asyncHandler(async (request, response) => {
  const result = await retryProjectPipeline(request.params.projectId, request.user!.id);
  response.status(202).json({ data: result });
});

export const importRepository: RequestHandler = asyncHandler(async (request, response) => {
  const result = await startRepositoryImport(request.params.projectId, request.user!.id);
  response.status(202).json({ data: result });
});

export const cancelImport: RequestHandler = asyncHandler(async (request, response) => {
  const project = await cancelRepositoryImport(request.params.projectId, request.user!.id);
  response.status(200).json({ data: { project } });
});

export const updateIndex: RequestHandler = asyncHandler(async (request, response) => {
  const { files, deletedPaths } = updateFilesSchema.parse(request.body);
  const result = await indexProjectFiles(
    request.params.projectId,
    request.user!.id,
    files,
    { incremental: true, deletedPaths }
  );
  response.status(200).json({ data: result });
});

export const deleteVectors: RequestHandler = asyncHandler(async (request, response) => {
  const result = await deleteProjectVectors(request.params.projectId, request.user!.id);
  response.status(200).json({ data: result });
});

export const update: RequestHandler = asyncHandler(async (request, response) => {
  const input = updateProjectSchema.parse(request.body);
  const project = await updateProject(request.params.projectId, request.user!.id, input);
  response.status(200).json({
    data: {
      project: {
        id: String(project._id),
        name: project.name,
        repositoryUrl: project.repositoryUrl,
        indexingStatus: project.indexingStatus,
        indexingError: project.indexingError,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      }
    }
  });
});

export const remove: RequestHandler = asyncHandler(async (request, response) => {
  abortProjectImportController(request.params.projectId);
  const result = await deleteProject(request.params.projectId, request.user!.id);
  for (const missionId of result.cancelledMissionIds) {
    cancelMissionExecution(missionId);
  }
  response.status(204).end();
});

export const githubInsights: RequestHandler = asyncHandler(async (request, response) => {
  const branch = typeof request.query.branch === "string" ? request.query.branch : undefined;
  const insights = await getProjectGitHubInsights(request.params.projectId, request.user!.id, branch);
  response.status(200).json({ data: insights });
});

const githubCompareQuerySchema = z.object({
  commitSha: z.string().trim().min(7).max(64).optional(),
  base: z.string().trim().min(1).max(120).optional(),
  head: z.string().trim().min(1).max(120).optional()
}).strict();

export const githubCompare: RequestHandler = asyncHandler(async (request, response) => {
  const query = githubCompareQuerySchema.parse(request.query);
  const comparison = await compareProjectGitHubChanges(request.params.projectId, request.user!.id, query);
  response.status(200).json({ data: comparison });
});

const githubSyncBodySchema = z.object({
  branch: z.string().trim().min(1).max(120).optional()
}).strict();

export const githubSync: RequestHandler = asyncHandler(async (request, response) => {
  const { branch } = githubSyncBodySchema.parse(request.body ?? {});
  const result = await syncProjectGitHubRepository(request.params.projectId, request.user!.id, branch);
  response.status(200).json({ data: result });
});
