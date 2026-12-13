import mongoose from "mongoose";
import { AppError } from "./app-error.js";

export const assertDatabaseConnected = () => {
  if (mongoose.connection.readyState !== 1) {
    throw new AppError(503, "Database service is temporarily unavailable", "DATABASE_UNAVAILABLE");
  }
};
