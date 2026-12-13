import type { RequestHandler } from "express";
import { authService } from "../services/auth.service.js";
import { loginSchema, registrationSchema } from "../validators/auth.validators.js";
import { asyncHandler } from "../utils/async-handler.js";
import { AUTH_COOKIE_NAME, authCookieOptions, clearAuthCookie } from "../utils/auth-cookie.js";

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

export const logout: RequestHandler = asyncHandler(async (request, response) => {
  await authService.revokeSessions(request.user!.id);
  clearAuthCookie(response);
  response.status(204).end();
});
