import type { RequestHandler } from "express";
import mongoose from "mongoose";
import { User } from "../models/user.model.js";
import { authService, verifyToken } from "../services/auth.service.js";
import { loginSchema, registrationSchema } from "../validators/auth.validators.js";
import { AppError } from "../utils/app-error.js";
import { asyncHandler } from "../utils/async-handler.js";
import { AUTH_COOKIE_NAME, authCookieOptions, clearAuthCookie } from "../utils/auth-cookie.js";
import { assertDatabaseConnected } from "../utils/db-health.js";

export const register: RequestHandler = asyncHandler(async (request, response) => {
  const input = registrationSchema.parse(request.body);
  const result = await authService.register(input);
  response.cookie(AUTH_COOKIE_NAME, result.token, authCookieOptions());
  response.status(201).json({ data: { user: result.user } });
});

export const login: RequestHandler = asyncHandler(async (request, response) => {
  const input = loginSchema.parse(request.body);
  const result = await authService.login(input);
  response.cookie(AUTH_COOKIE_NAME, result.token, authCookieOptions());
  response.status(200).json({ data: { user: result.user } });
});

export const getProfile: RequestHandler = asyncHandler(async (request, response) => {
  const user = await authService.getProfile(request.user!.id);
  response.status(200).json({ data: { user } });
});

export const getSession: RequestHandler = asyncHandler(async (request, response) => {
  const token = request.cookies?.[AUTH_COOKIE_NAME];
  if (typeof token !== "string" || token.length === 0) {
    response.status(200).json({ data: { authenticated: false, user: null } });
    return;
  }

  let claims: { userId: string; tokenVersion: number };
  try {
    claims = verifyToken(token);
  } catch (error) {
    clearAuthCookie(response);
    const code = error instanceof AppError ? error.code : "INVALID_TOKEN";
    response.status(200).json({ data: { authenticated: false, user: null, code } });
    return;
  }

  if (!mongoose.isValidObjectId(claims.userId)) {
    clearAuthCookie(response);
    response.status(200).json({ data: { authenticated: false, user: null, code: "INVALID_TOKEN" } });
    return;
  }

  assertDatabaseConnected();
  const user = await User.findById(claims.userId).select("+tokenVersion");
  if (!user || user.tokenVersion !== claims.tokenVersion) {
    clearAuthCookie(response);
    response.status(200).json({ data: { authenticated: false, user: null, code: "INVALID_SESSION" } });
    return;
  }

  response.status(200).json({
    data: {
      authenticated: true,
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      }
    }
  });
});

export const logout: RequestHandler = asyncHandler(async (request, response) => {
  await authService.revokeSessions(request.user!.id);
  clearAuthCookie(response);
  response.status(204).end();
});
