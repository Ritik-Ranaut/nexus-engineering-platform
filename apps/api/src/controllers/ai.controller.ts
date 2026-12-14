import type { RequestHandler } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { checkAIProviderHealth, embedText, generateText } from "../services/ai.service.js";
import { asyncHandler } from "../utils/async-handler.js";

export const health: RequestHandler = asyncHandler(async (_request, response) => {
  const startedAt = Date.now();
  console.info("AI health check started", {
    event: "ai_health_check_attempt",
    provider: env.AI_PROVIDER
  });
  try {
    const provider = await checkAIProviderHealth();
    const modelsAvailable = provider.chatModel.available &&
      provider.embeddingModel.available && provider.embeddingModel.capable;
    const status = !provider.connected ? "unavailable" : modelsAvailable ? "healthy" : "degraded";
    const responseStatus = status === "healthy" ? 200 : 503;
    console.info("AI health check completed", {
      event: "ai_health_check",
      provider: provider.provider,
      status,
      httpStatus: responseStatus,
      connected: provider.connected,
      chatModelAvailable: provider.chatModel.available,
      embeddingModelAvailable: provider.embeddingModel.available && provider.embeddingModel.capable,
      latencyMs: Date.now() - startedAt
    });
    response.status(responseStatus).json({
      data: {
        status,
        services: {
          api: { status: "healthy" },
          aiService: { status },
          llmProvider: { status }
        },
        ollama: {
          connected: provider.connected,
          chatModelAvailable: provider.chatModel.available,
          embeddingModelAvailable: provider.embeddingModel.available && provider.embeddingModel.capable
        }
      }
    });
  } catch (error) {
    const cause = typeof error === "object" && error !== null && "cause" in error
      ? (error as { cause?: { code?: unknown } }).cause
      : undefined;
    console.warn("Ollama health check failed", {
      event: "ai_health_check",
      provider: env.AI_PROVIDER,
      httpStatus: 503,
      errorType: error instanceof Error ? error.name : "UnknownError",
      errorCode: typeof cause?.code === "string" ? cause.code : undefined,
      timedOut: error instanceof Error && error.name === "TimeoutError",
      latencyMs: Date.now() - startedAt
    });
    response.status(503).json({
      data: {
        status: "unavailable",
        services: {
          api: { status: "healthy" },
          aiService: { status: "unavailable" },
          llmProvider: { status: "unavailable" }
        },
        ollama: {
          connected: false,
          chatModelAvailable: false,
          embeddingModelAvailable: false
        }
      }
    });
  }
});

const playgroundSchema = z.object({
  prompt: z.string().trim().min(1).max(2_000)
}).strict();

export const playground: RequestHandler = asyncHandler(async (request, response) => {
  const { prompt } = playgroundSchema.parse(request.body);
  const text = await generateText(prompt);
  const embedding = await embedText(prompt);
  response.status(200).json({
    data: {
      provider: env.AI_PROVIDER,
      chatModel: env.OLLAMA_CHAT_MODEL,
      embeddingModel: env.OLLAMA_EMBEDDING_MODEL,
      text,
      embeddingDimensions: embedding.length
    }
  });
});
