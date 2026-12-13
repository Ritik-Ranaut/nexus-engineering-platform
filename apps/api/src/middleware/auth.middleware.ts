import type { RequestHandler } from "express";
import mongoose from "mongoose";
import { User } from "../models/user.model.js";
import { verifyToken } from "../services/auth.service.js";
import { AppError } from "../utils/app-error.js";
import { AUTH_COOKIE_NAME, clearAuthCookie } from "../utils/auth-cookie.js";
import { assertDatabaseConnected } from "../utils/db-health.js";
import { asyncHandler } from "../utils/async-handler.js";

export const requireAuth: RequestHandler = asyncHandler(async (request, response, next) => {
  const token = request.cookies?.[AUTH_COOKIE_NAME];
  if (typeof token !== "string" || token.length === 0) {
    throw new AppError(401, "Authentication required", "AUTHENTICATION_REQUIRED");
  }

  let claims: { userId: string; tokenVersion: number };
  try {
    claims = verifyToken(token);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 401) {
      clearAuthCookie(response);
    }
    throw error;
  }

  if (!mongoose.isValidObjectId(claims.userId)) {
    clearAuthCookie(response);
    throw new AppError(401, "Invalid authentication token", "INVALID_TOKEN");
  }

  assertDatabaseConnected();
  const user = await User.findById(claims.userId).select("+tokenVersion");
  if (!user || user.tokenVersion !== claims.tokenVersion) {
    clearAuthCookie(response);
    throw new AppError(401, "Authentication session is invalid", "INVALID_SESSION");
  }
  request.user = { id: String(user._id), name: user.name, email: user.email };
  next();
});
