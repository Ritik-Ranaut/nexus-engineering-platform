import type { RequestHandler } from "express";
import { AppError } from "../utils/app-error.js";

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

export const validateObjectIdParams = (...paramNames: string[]): RequestHandler =>
  (request, _response, next) => {
    for (const name of paramNames) {
      const value = request.params[name];
      if (value !== undefined && !OBJECT_ID_PATTERN.test(value)) {
        next(new AppError(400, `Invalid ${name} format`, "INVALID_REQUEST"));
        return;
      }
    }
    next();
  };
