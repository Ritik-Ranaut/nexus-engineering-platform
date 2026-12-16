import type { RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../utils/async-handler.js";
import { analyzeProjectLogs } from "../services/debug-log.service.js";
import {
  generateTestsForProjectFile,
  getProjectTestingSummary
} from "../services/test-engine.service.js";

const analyzeLogsSchema = z.object({
  logs: z.string().trim().min(5).max(80_000)
}).strict();

const generateTestsSchema = z.object({
  filePath: z.string().trim().min(1).max(512)
}).strict();

export const analyzeLogs: RequestHandler = asyncHandler(async (request, response) => {
  const { logs } = analyzeLogsSchema.parse(request.body);
  const controller = new AbortController();
  request.once("aborted", () => controller.abort());
  const result = await analyzeProjectLogs(
    request.params.projectId,
    request.user!.id,
    logs,
    controller.signal
  );
  response.status(200).json({ data: result });
});

export const testingSummary: RequestHandler = asyncHandler(async (request, response) => {
  const summary = await getProjectTestingSummary(request.params.projectId, request.user!.id);
  response.status(200).json({ data: summary });
});

export const generateTests: RequestHandler = asyncHandler(async (request, response) => {
  const { filePath } = generateTestsSchema.parse(request.body);
  const controller = new AbortController();
  request.once("aborted", () => controller.abort());
  const result = await generateTestsForProjectFile(
    request.params.projectId,
    request.user!.id,
    filePath,
    controller.signal
  );
  response.status(201).json({ data: result });
});
