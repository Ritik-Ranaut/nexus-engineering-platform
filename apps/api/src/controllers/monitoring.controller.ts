import type { RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../utils/async-handler.js";
import { getMonitoringOverview, recordRuntimeError } from "../services/monitoring.service.js";
import { AIRequest } from "../models/ai-request.model.js";
import { AnalysisJob } from "../models/analysis-job.model.js";

const clientErrorSchema = z.object({
  route: z.string().trim().min(1).max(200).optional(),
  message: z.string().trim().min(1).max(600),
  stackSummary: z.string().trim().max(800).optional(),
  severity: z.enum(["critical", "high", "medium", "low"]).default("medium"),
  errorCode: z.string().trim().max(80).optional()
}).strict();

export const overview: RequestHandler = asyncHandler(async (request, response) => {
  const userId = request.user!.id;
  const [recentAiRequests, activeJobs, recentFailedJobs] = await Promise.all([
    AIRequest.find({ ownerId: userId })
      .sort({ createdAt: -1 })
      .limit(20)
      .select("requestId projectId model embeddingModel latencyMs status errorCode tokenUsage createdAt")
      .lean(),
    AnalysisJob.find({
      ownerId: userId,
      status: { $in: ["QUEUED", "IMPORTING", "VERIFYING", "DISCOVERING", "INDEXING", "ANALYZING"] }
    })
      .sort({ updatedAt: -1 })
      .limit(10)
      .select("jobId projectId sourceType status currentStage progressPercent startedAt updatedAt")
      .lean(),
    AnalysisJob.find({
      ownerId: userId,
      status: { $in: ["FAILED", "PARTIALLY_COMPLETED"] }
    })
      .sort({ updatedAt: -1 })
      .limit(10)
      .select("jobId projectId sourceType status currentStage failure warnings updatedAt")
      .lean()
  ]);

  response.status(200).json({
    data: {
      ...getMonitoringOverview(),
      aiUsage: {
        recentRequests: recentAiRequests.map((item) => ({
          requestId: item.requestId,
          projectId: String(item.projectId),
          model: item.model,
          embeddingModel: item.embeddingModel,
          latencyMs: item.latencyMs,
          status: item.status,
          errorCode: item.errorCode,
          tokenUsage: item.tokenUsage,
          createdAt: item.createdAt
        })),
        totalRecent: recentAiRequests.length,
        failedRecent: recentAiRequests.filter((item) => item.status === "failed").length
      },
      jobs: {
        active: activeJobs,
        recentIssues: recentFailedJobs
      }
    }
  });
});

export const reportClientError: RequestHandler = asyncHandler(async (request, response) => {
  const input = clientErrorSchema.parse(request.body);
  const recorded = recordRuntimeError({
    requestId: request.requestId,
    service: "web",
    severity: input.severity,
    route: input.route,
    errorCode: input.errorCode ?? "WEB_RUNTIME_ERROR",
    message: input.message,
    stackSummary: input.stackSummary
  });
  response.status(201).json({ data: { eventId: recorded.eventId, timestamp: recorded.timestamp } });
});
