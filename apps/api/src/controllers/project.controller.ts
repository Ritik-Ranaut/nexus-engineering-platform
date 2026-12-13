import type { RequestHandler } from "express";
import { asyncHandler } from "../utils/async-handler.js";
import {
  createProjectSchema,
  indexFilesSchema,
  updateFilesSchema
} from "../validators/project.validators.js";
import {
  createProject,
  deleteProjectVectors,
  getOwnedProject,
  indexProjectFiles,
  listProjects
} from "../services/project.service.js";
import {
  cancelRepositoryImport,
  getProjectManifestAndJob,
  queueAutoAnalysisJob,
  retryProjectPipeline,
  startRepositoryImport,
  startZipImport
} from "../services/project-import.service.js";
import { AppError } from "../utils/app-error.js";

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
