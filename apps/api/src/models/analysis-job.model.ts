import { Schema, model } from "mongoose";

export const analysisJobStatuses = [
  "QUEUED",
  "IMPORTING",
  "VERIFYING",
  "DISCOVERING",
  "INDEXING",
  "ANALYZING",
  "COMPLETED",
  "PARTIALLY_COMPLETED",
  "FAILED",
  "CANCELLED"
] as const;

export type AnalysisJobStatus = typeof analysisJobStatuses[number];

const jobStageSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 64 },
    status: {
      type: String,
      enum: ["pending", "running", "completed", "failed", "skipped"],
      required: true,
      default: "pending"
    },
    message: { type: String, maxlength: 300 },
    updatedAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const analysisJobSchema = new Schema(
  {
    jobId: { type: String, required: true, unique: true },
    ownerId: { type: String, required: true },
    projectId: { type: String, required: true },
    generation: { type: Number, default: 0 },
    sourceType: {
      type: String,
      enum: ["github", "zip", "folder", "files"],
      required: true
    },
    revisionKey: { type: String, maxlength: 512 },
    status: {
      type: String,
      enum: analysisJobStatuses,
      required: true,
      default: "QUEUED"
    },
    currentStage: { type: String, required: true, default: "Queued", maxlength: 200 },
    progressPercent: { type: Number, min: 0, max: 100, default: 0 },
    stages: { type: [jobStageSchema], default: [] },
    warnings: { type: [String], default: [] },
    failure: {
      code: { type: String, maxlength: 80 },
      message: { type: String, maxlength: 500 }
    },
    analysisRunId: { type: String, maxlength: 128 },
    reportId: { type: String, maxlength: 128 },
    startedAt: Date,
    completedAt: Date
  },
  { timestamps: true, versionKey: false, collection: "analysis_jobs" }
);

analysisJobSchema.index({ ownerId: 1, projectId: 1, createdAt: -1 });
analysisJobSchema.index({ status: 1, updatedAt: 1 });

export const AnalysisJob = model("AnalysisJob", analysisJobSchema);
