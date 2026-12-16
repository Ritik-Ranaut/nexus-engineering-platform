import { z } from "zod";
import { parsePublicGitHubRepositoryUrl } from "../services/github-repository.service.js";

export const createProjectSchema = z.object({
  name: z.string().trim().max(120).optional(),
  repositoryUrl: z.string().trim().max(2048).optional()
}).strict().superRefine((data, context) => {
  const hasName = Boolean(data.name && data.name.trim().length > 0);
  const hasRepo = Boolean(data.repositoryUrl && data.repositoryUrl.trim().length > 0);
  if (!hasName && !hasRepo) {
    context.addIssue({
      code: "custom",
      path: ["name"],
      message: "Project name is required"
    });
  }
  if (data.repositoryUrl) {
    try {
      parsePublicGitHubRepositoryUrl(data.repositoryUrl);
    } catch (error) {
      context.addIssue({
        code: "custom",
        path: ["repositoryUrl"],
        message: error instanceof Error ? error.message : "Enter a valid public GitHub repository URL"
      });
    }
  }
});

export const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  repositoryUrl: z.string().trim().max(2048).nullable().optional()
}).strict().superRefine((data, context) => {
  if (data.name === undefined && data.repositoryUrl === undefined) {
    context.addIssue({
      code: "custom",
      message: "Provide name or repositoryUrl to update"
    });
  }
  if (typeof data.repositoryUrl === "string" && data.repositoryUrl.trim().length > 0) {
    try {
      parsePublicGitHubRepositoryUrl(data.repositoryUrl);
    } catch (error) {
      context.addIssue({
        code: "custom",
        path: ["repositoryUrl"],
        message: error instanceof Error ? error.message : "Enter a valid public GitHub repository URL"
      });
    }
  }
});

export const indexFilesSchema = z.object({
  files: z.array(z.object({
    path: z.string().min(1).max(512),
    content: z.string().max(300_000)
  }).strict()).min(1).max(100),
  autoAnalyze: z.boolean().optional(),
  sourceType: z.enum(["folder", "files"]).optional()
}).strict().refine(
  ({ files }) => files.reduce((total, file) => total + Buffer.byteLength(file.content, "utf8"), 0) <= 4_000_000,
  { message: "Combined file contents must be 4 MB or smaller", path: ["files"] }
);

export const updateFilesSchema = z.object({
  files: z.array(z.object({
    path: z.string().min(1).max(512),
    content: z.string().max(300_000)
  }).strict()).max(100).default([]),
  deletedPaths: z.array(z.string().min(1).max(512)).max(100).default([])
}).strict().refine(
  ({ files, deletedPaths }) => files.length > 0 || deletedPaths.length > 0,
  { message: "Provide at least one changed file or deleted path" }
).refine(
  ({ files }) => files.reduce((total, file) => total + Buffer.byteLength(file.content, "utf8"), 0) <= 4_000_000,
  { message: "Combined file contents must be 4 MB or smaller", path: ["files"] }
);

export const semanticSearchSchema = z.object({
  query: z.string().trim().min(1).max(4_000),
  topK: z.number().int().min(1).max(100).optional(),
  fileId: z.string().min(1).max(128).optional(),
  filePath: z.string().min(1).max(512).optional(),
  language: z.string().min(1).max(40).optional()
}).strict();

export const chatSchema = z.object({
  question: z.string().trim().min(3).max(4_000),
  topK: z.number().int().min(1).max(20).optional()
}).strict();

export const conversationSchema = z.object({
  title: z.string().trim().min(1).max(120).optional()
}).strict();

export const conversationMessageSchema = z.object({
  question: z.string().trim().min(3).max(4_000),
  topK: z.number().int().min(1).max(20).optional()
}).strict();
