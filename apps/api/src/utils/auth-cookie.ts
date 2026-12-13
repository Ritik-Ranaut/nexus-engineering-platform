import type { CookieOptions, Response } from "express";
import { env } from "../config/env.js";

export const AUTH_COOKIE_NAME = "nexus_token";

export const authCookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: env.NODE_ENV === "production",
  sameSite: "strict",
  maxAge: env.JWT_EXPIRES_IN_SECONDS * 1000,
  path: "/"
});

export const clearAuthCookie = (response: Response) => {
  response.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/"
  });
};
