import cors from "cors";
import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import mongoose from "mongoose";
import { env } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./middleware/error.middleware.js";
import authRoutes from "./routes/auth.routes.js";
import projectRoutes from "./routes/project.routes.js";
import aiRoutes from "./routes/ai.routes.js";
import monitoringRoutes from "./routes/monitoring.routes.js";
import { cancelMission, decideMissionAction, getMission } from "./controllers/mission.controller.js";
import { requireAuth } from "./middleware/auth.middleware.js";
import { validateObjectIdParams } from "./middleware/validate-params.middleware.js";
import { aiProvider } from "./services/ai-provider.js";
import { isGitAvailable } from "./services/github-clone.service.js";
import { getActiveSocketConnections, requestMonitoringMiddleware } from "./services/monitoring.service.js";
import { isSocketAttached } from "./realtime/mission-socket.js";

export const createApp = () => {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(cors({ origin: env.WEB_ORIGIN, credentials: true }));
  app.use(express.json({ limit: "5mb" }));
  app.use(cookieParser());
  app.use(requestMonitoringMiddleware);
  app.get("/api/health", async (_request, response) => {
    let mongodb = false;
    if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
      try {
        await mongoose.connection.db.admin().ping();
        mongodb = true;
      } catch {
        mongodb = false;
      }
    }

    let ollamaStatus: "healthy" | "degraded" | "unavailable" = "unavailable";
    let aiDetails = {
      connected: false,
      chatModelAvailable: false,
      embeddingModelAvailable: false,
      chatModel: env.OLLAMA_CHAT_MODEL,
      embeddingModel: env.OLLAMA_EMBEDDING_MODEL
    };
    try {
      const health = await Promise.race([
        aiProvider.checkHealth(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_500))
      ]);
      if (health && health.connected) {
        const embeddingOk = health.embeddingModel.available && health.embeddingModel.capable;
        aiDetails = {
          connected: true,
          chatModelAvailable: health.chatModel.available,
          embeddingModelAvailable: embeddingOk,
          chatModel: health.chatModel.name,
          embeddingModel: health.embeddingModel.name
        };
        ollamaStatus = health.chatModel.available && embeddingOk ? "healthy" : "degraded";
      }
    } catch {
      ollamaStatus = "unavailable";
    }

    const gitAvailable = await isGitAvailable().catch(() => false);
    const overallStatus = !mongodb
      ? "unavailable"
      : ollamaStatus === "healthy"
        ? "ok"
        : "degraded";
    const healthState = !mongodb
      ? "offline"
      : ollamaStatus === "healthy"
        ? "online"
        : "degraded";

    response.status(mongodb ? 200 : 503).json({
      status: overallStatus,
      healthState,
      mongodb,
      services: {
        api: { status: "healthy" },
        mongodb: { status: mongodb ? "healthy" : "unavailable" },
        ollama: {
          status: ollamaStatus,
          ...aiDetails
        },
        embeddings: {
          status: !aiDetails.connected
            ? "unavailable"
            : aiDetails.embeddingModelAvailable
              ? "healthy"
              : "degraded",
          model: env.OLLAMA_EMBEDDING_MODEL,
          dimensions: env.AI_VECTOR_DIMENSIONS
        },
        langgraph: {
          status: !aiDetails.connected
            ? "unavailable"
            : aiDetails.chatModelAvailable
              ? "healthy"
              : "degraded"
        },
        socketio: {
          status: isSocketAttached() ? "healthy" : "not_attached",
          activeConnections: getActiveSocketConnections()
        },
        git: {
          status: gitAvailable ? "healthy" : "degraded",
          available: gitAvailable
        },
        githubToken: {
          status: env.GITHUB_TOKEN ? "healthy" : "not_configured",
          configured: Boolean(env.GITHUB_TOKEN)
        },
        vectorSearch: {
          status: mongodb ? "healthy" : "unavailable",
          mode: "atlas_with_cosine_fallback"
        },
        pythonAiService: {
          status: "not_configured",
          mode: "typescript_native_in_api"
        }
      }
    });
  });
  app.use("/api/auth", authRoutes);
  app.use("/api/projects", projectRoutes);
  app.use("/api/missions", requireAuth);
  app.get("/api/missions/:missionId", validateObjectIdParams("missionId"), getMission);
  app.post("/api/missions/:missionId/cancel", validateObjectIdParams("missionId"), cancelMission);
  app.post("/api/missions/:missionId/actions/:actionId/decision", validateObjectIdParams("missionId"), decideMissionAction);
  app.use("/api/ai", aiRoutes);
  app.use("/api/monitoring", monitoringRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};
