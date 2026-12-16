import type { ErrorRequestHandler, RequestHandler } from "express";
import mongoose from "mongoose";
import { ZodError } from "zod";
import { AppError } from "../utils/app-error.js";
import { recordRuntimeError } from "../services/monitoring.service.js";

export const notFoundHandler: RequestHandler = (_request, response) => {
  response.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
};

export const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
  const route = request.originalUrl || request.path;
  const requestId = request.requestId;

  if (error instanceof AppError) {
    if (error.statusCode >= 500) {
      response.locals.errorRecorded = true;
      recordRuntimeError({
        requestId,
        service: error.code.startsWith("AI_") || error.code.startsWith("EMBEDDING") ? "ai" : "api",
        severity: "high",
        route,
        statusCode: error.statusCode,
        errorCode: error.code,
        message: error.message
      });
    }
    response.status(error.statusCode).json({
      error: { code: error.code, message: error.message }
    });
    return;
  }
  if (error instanceof ZodError) {
    response.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: error.issues.map(({ path, message }) => ({ path: path.join("."), message }))
      }
    });
    return;
  }
  if (error instanceof mongoose.Error.ValidationError) {
    response.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Invalid user data" } });
    return;
  }
  if (error instanceof mongoose.Error.CastError) {
    response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Invalid request data" } });
    return;
  }
  if (error instanceof SyntaxError && "body" in error) {
    response.status(400).json({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } });
    return;
  }
  if (typeof error === "object" && error !== null && "type" in error && error.type === "entity.too.large") {
    response.status(413).json({
      error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds the 5 MB limit" }
    });
    return;
  }
  if (
    error instanceof mongoose.Error &&
    /MongoServerSelectionError|MongoNetworkError|buffering timed out|not connected/i.test(error.message)
  ) {
    response.locals.errorRecorded = true;
    recordRuntimeError({
      requestId,
      service: "mongodb",
      severity: "critical",
      route,
      statusCode: 503,
      errorCode: "DATABASE_UNAVAILABLE",
      message: error.message
    });
    response.status(503).json({
      error: { code: "DATABASE_UNAVAILABLE", message: "Database service is temporarily unavailable" }
    });
    return;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    (("code" in error && error.code === 11000) ||
      ("name" in error && /MongoServerSelectionError|MongoNetworkError/i.test(String(error.name))))
  ) {
    const isDuplicate = "code" in error && error.code === 11000;
    if (!isDuplicate) {
      response.locals.errorRecorded = true;
      recordRuntimeError({
        requestId,
        service: "mongodb",
        severity: "critical",
        route,
        statusCode: 503,
        errorCode: "DATABASE_UNAVAILABLE",
        message: "MongoDB network or server selection error"
      });
    }
    response.status(isDuplicate ? 409 : 503).json({
      error: isDuplicate
        ? { code: "CONFLICT", message: "A conflicting record already exists" }
        : { code: "DATABASE_UNAVAILABLE", message: "Database service is temporarily unavailable" }
    });
    return;
  }
  response.locals.errorRecorded = true;
  recordRuntimeError({
    requestId,
    service: "api",
    severity: "critical",
    route,
    statusCode: 500,
    errorCode: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : "An unexpected error occurred",
    stackSummary: error instanceof Error ? error.stack : undefined
  });
  console.error("Unhandled API error", { requestId, errorType: error instanceof Error ? error.name : "UnknownError" });
  response.status(500).json({ error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" } });
};
