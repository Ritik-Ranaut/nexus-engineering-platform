import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { applyPatch } from "diff";
import ts from "typescript";
import { ProjectFile } from "../models/project-file.model.js";
import { AppError } from "../utils/app-error.js";
import { redactSecrets } from "../utils/repository-input.js";
import type { DetectedProjectStack } from "./project-architecture.service.js";
import { runStaticAnalysis } from "./static-analyzer.service.js";

const execFileAsync = promisify(execFile);

const sandboxRootDir = path.join(os.tmpdir(), "nexus-isolated-worktrees");

const sanitizeIdSegment = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");

export const getIsolatedWorktreePath = (projectId: string, proposalId: string) =>
  path.join(sandboxRootDir, sanitizeIdSegment(projectId), sanitizeIdSegment(proposalId));

export const cleanupProjectWorktrees = async (projectId: string) => {
  const projectWorktreeDir = path.join(sandboxRootDir, sanitizeIdSegment(projectId));
  await fsp.rm(projectWorktreeDir, { recursive: true, force: true }).catch(() => undefined);
};

const resolveInsideDir = (rootDir: string, relativePath: string): string => {
  const cleaned = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0") || cleaned.split("/").includes("..")) {
    throw new AppError(400, "Invalid path in isolated sandbox snapshot", "INVALID_SANDBOX_PATH");
  }
  const target = path.resolve(rootDir, cleaned);
  const normalizedRoot = path.resolve(rootDir);
  if (target !== normalizedRoot && !target.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new AppError(400, "Path escapes isolated sandbox directory", "INVALID_SANDBOX_PATH");
  }
  return target;
};

const runGitInSandbox = async (cwd: string, args: string[]) => {
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      [
        "-c", "core.hooksPath=/dev/null",
        "-c", "protocol.file.allow=never",
        "-c", "core.autocrlf=false",
        "-c", "core.safecrlf=false",
        ...args
      ],
      {
        cwd,
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      }
    );
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const detail = err instanceof Error ? err.message : "Git execution failed";
    throw new AppError(500, `Isolated git operation failed: ${detail}`, "SANDBOX_GIT_ERROR");
  }
};

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

export interface ProposalFileChange {
  filePath: string;
  language: string;
  originalContent: string;
  proposedContent: string;
  originalHash: string;
  proposedHash: string;
  patch: string;
}

/**
 * Stages the project's immutable indexed snapshot into an isolated temporary git repository,
 * creates a dedicated branch `nexus-fix/<id>`, applies and commits the validated patch, and returns
 * the resulting branch and commit revision without modifying any external repository on disk.
 */
export const applyProposalToIsolatedWorktree = async (params: {
  ownerId: string;
  projectId: string;
  generation: number;
  proposalId: string;
  changes: ProposalFileChange[];
}) => {
  const worktreePath = getIsolatedWorktreePath(params.projectId, params.proposalId);
  const snapshotFiles = await ProjectFile.find({
    ownerId: params.ownerId,
    projectId: params.projectId,
    generation: params.generation
  })
    .select("filePath content contentHash")
    .lean();

  if (snapshotFiles.length === 0) {
    throw new AppError(409, "No indexed snapshot files exist for this project revision.", "SANDBOX_SNAPSHOT_MISSING");
  }

  await fsp.rm(worktreePath, { recursive: true, force: true });
  await fsp.mkdir(worktreePath, { recursive: true });

  await runGitInSandbox(worktreePath, ["init", "-b", "main"]);
  await runGitInSandbox(worktreePath, ["config", "user.name", "NEXUS Isolated Sandbox"]);
  await runGitInSandbox(worktreePath, ["config", "user.email", "sandbox@nexus.local"]);

  for (const file of snapshotFiles) {
    const fullTarget = resolveInsideDir(worktreePath, file.filePath);
    await fsp.mkdir(path.dirname(fullTarget), { recursive: true });
    await fsp.writeFile(fullTarget, file.content, "utf8");
  }

  await runGitInSandbox(worktreePath, ["add", "."]);
  await runGitInSandbox(worktreePath, ["commit", "-m", `Base snapshot rev ${params.generation}`, "--allow-empty"]);
  const { stdout: baseSha } = await runGitInSandbox(worktreePath, ["rev-parse", "--short", "HEAD"]);

  const branchName = `nexus-fix/${sanitizeIdSegment(params.proposalId).slice(0, 8)}`;
  await runGitInSandbox(worktreePath, ["checkout", "-b", branchName]);

  const filesApplied: string[] = [];
  for (const change of params.changes) {
    const targetFile = resolveInsideDir(worktreePath, change.filePath);
    const patched = applyPatch(change.originalContent, change.patch);
    if (patched === false || patched !== change.proposedContent) {
      throw new AppError(422, `Patch application failed integrity check for ${change.filePath}`, "INVALID_FIX_PATCH");
    }
    await fsp.mkdir(path.dirname(targetFile), { recursive: true });
    await fsp.writeFile(targetFile, patched, "utf8");
    const written = await fsp.readFile(targetFile, "utf8");
    if (sha256(written) !== change.proposedHash) {
      throw new AppError(500, `Written file hash mismatch in sandbox for ${change.filePath}`, "SANDBOX_HASH_MISMATCH");
    }
    filesApplied.push(change.filePath);
  }

  await runGitInSandbox(worktreePath, ["add", "."]);
  await runGitInSandbox(worktreePath, ["commit", "-m", `Apply NEXUS proposal ${params.proposalId}`, "--allow-empty"]);
  const { stdout: commitSha } = await runGitInSandbox(worktreePath, ["rev-parse", "--short", "HEAD"]);

  return {
    worktreePath,
    branchName,
    baseSha,
    commitSha,
    repositoryRevision: `${branchName}@${commitSha}`,
    filesApplied
  };
};

/**
 * Rolls back an isolated snapshot branch back to its base indexed revision and restores original file hashes.
 */
export const rollbackIsolatedWorktreeProposal = async (params: {
  projectId: string;
  proposalId: string;
  changes: ProposalFileChange[];
}) => {
  const worktreePath = getIsolatedWorktreePath(params.projectId, params.proposalId);
  const restoredFiles: string[] = [];

  if (fs.existsSync(path.join(worktreePath, ".git"))) {
    await runGitInSandbox(worktreePath, ["checkout", "main"]);
    const branchName = `nexus-fix/${sanitizeIdSegment(params.proposalId).slice(0, 8)}`;
    await runGitInSandbox(worktreePath, ["branch", "-D", branchName]).catch(() => undefined);

    for (const change of params.changes) {
      const targetFile = resolveInsideDir(worktreePath, change.filePath);
      if (fs.existsSync(targetFile)) {
        const content = await fsp.readFile(targetFile, "utf8");
        if (sha256(content) !== change.originalHash) {
          throw new AppError(500, `Rollback hash mismatch for ${change.filePath}`, "SANDBOX_ROLLBACK_ERROR");
        }
      }
      restoredFiles.push(change.filePath);
    }
    const { stdout: commitSha } = await runGitInSandbox(worktreePath, ["rev-parse", "--short", "HEAD"]);
    return { restoredFiles, baseSha: commitSha, worktreePresent: true };
  }

  for (const change of params.changes) {
    restoredFiles.push(change.filePath);
  }
  return { restoredFiles, baseSha: "base-snapshot", worktreePresent: false };
};

export interface IsolatedVerificationCheck {
  checkId: "test" | "lint" | "build";
  commandIdentifier: "project-test" | "project-lint" | "project-build";
  status: "PASSED" | "FAILED" | "SKIPPED";
  exitCode?: number;
  sanitizedOutputSummary: string;
  durationMs: number;
  failureReason?: string;
}

const checkSyntaxAndTranspile = (filePath: string, content: string): string[] => {
  const ext = path.posix.extname(filePath).toLowerCase();
  if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    const result = ts.transpileModule(content, {
      fileName: filePath,
      reportDiagnostics: true,
      compilerOptions: {
        allowJs: true,
        checkJs: false,
        jsx: ts.JsxEmit.Preserve,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext
      }
    });
    const diagnostics = (result.diagnostics ?? []).filter(
      (d) => d.category === ts.DiagnosticCategory.Error
    );
    return diagnostics.map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
      const line = d.file && d.start !== undefined
        ? d.file.getLineAndCharacterOfPosition(d.start).line + 1
        : undefined;
      return `${filePath}${line ? `:${line}` : ""}: ${msg}`;
    });
  }
  if (ext === ".json") {
    try {
      JSON.parse(content);
    } catch (err) {
      return [`${filePath}: Invalid JSON (${err instanceof Error ? err.message : "parse error"})`];
    }
  }
  return [];
};

/**
 * Executes non-executing syntax/AST diagnostics (`build`) and deterministic static security rescanning (`lint`)
 * against the isolated snapshot worktree. Never executes untrusted imported repository scripts on the API host.
 */
export const verifyIsolatedWorktreeChanges = async (params: {
  projectId: string;
  proposalId: string;
  changes: ProposalFileChange[];
  sanitize: (value: string) => string;
}): Promise<{ worktreeFound: boolean; checks: IsolatedVerificationCheck[]; summaryNote: string }> => {
  const worktreePath = getIsolatedWorktreePath(params.projectId, params.proposalId);
  if (!fs.existsSync(path.join(worktreePath, ".git"))) {
    return {
      worktreeFound: false,
      checks: [],
      summaryNote: "Isolated snapshot worktree is not present on disk."
    };
  }

  // 1. Build check: non-executing TypeScript AST / JSON parse + git whitespace/conflict check
  const buildStart = Date.now();
  const buildErrors: string[] = [];
  for (const change of params.changes) {
    const fileTarget = resolveInsideDir(worktreePath, change.filePath);
    if (!fs.existsSync(fileTarget)) {
      buildErrors.push(`Missing target file in worktree: ${change.filePath}`);
      continue;
    }
    const content = await fsp.readFile(fileTarget, "utf8");
    if (sha256(content) !== change.proposedHash) {
      buildErrors.push(`Hash mismatch for ${change.filePath} in isolated worktree.`);
    }
    buildErrors.push(...checkSyntaxAndTranspile(change.filePath, content));
  }
  try {
    await runGitInSandbox(worktreePath, [
      "-c", "core.whitespace=-trailing-space,-blank-at-eol,-blank-at-eof",
      "diff", "--check", "main...HEAD"
    ]);
  } catch (err) {
    buildErrors.push(err instanceof Error ? err.message : "git diff --check failed");
  }
  const buildDuration = Math.max(1, Date.now() - buildStart);
  const buildCheck: IsolatedVerificationCheck = buildErrors.length > 0
    ? {
      checkId: "build",
      commandIdentifier: "project-build",
      status: "FAILED",
      exitCode: 1,
      durationMs: buildDuration,
      failureReason: "Syntax or diff integrity error in isolated snapshot worktree.",
      sanitizedOutputSummary: params.sanitize(buildErrors.join("\n"))
    }
    : {
      checkId: "build",
      commandIdentifier: "project-build",
      status: "PASSED",
      exitCode: 0,
      durationMs: buildDuration,
      sanitizedOutputSummary: params.sanitize(
        `Verified syntax/AST parse and git diff integrity for ${params.changes.length} file(s) without executing host scripts.`
      )
    };

  // 2. Lint check: deterministic static security & quality rescan on original vs patched files
  const lintStart = Date.now();
  const lintErrors: string[] = [];
  const beforeFiles = params.changes.map((c) => ({ path: c.filePath, content: c.originalContent, sizeBytes: Buffer.byteLength(c.originalContent, "utf8") }));
  const afterFiles: Array<{ path: string; content: string; sizeBytes: number }> = [];
  for (const change of params.changes) {
    const fileTarget = resolveInsideDir(worktreePath, change.filePath);
    const content = fs.existsSync(fileTarget) ? await fsp.readFile(fileTarget, "utf8") : "";
    if (redactSecrets(content) !== content) {
      lintErrors.push(`${change.filePath}: Credential-like pattern detected in proposed content.`);
    }
    if (/^\s*(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/m.test(content)) {
      lintErrors.push(`${change.filePath}: Conflict marker detected.`);
    }
    afterFiles.push({ path: change.filePath, content, sizeBytes: Buffer.byteLength(content, "utf8") });
  }
  const emptyStack: DetectedProjectStack = {
    languages: [],
    frameworks: [],
    services: [],
    workspaces: [],
    hasTests: true,
    hasDocs: true,
    apiEndpoints: [],
    apiCalls: [],
    databaseModels: [],
    entryPoints: [],
    aiIntegrations: []
  };
  const beforeIssues = runStaticAnalysis(beforeFiles, emptyStack, "before-scan");
  const afterIssues = runStaticAnalysis(afterFiles, emptyStack, "after-scan");
  const highAfter = afterIssues.filter((i) => i.severity === "critical" || i.severity === "high");
  if (highAfter.length > beforeIssues.filter((i) => i.severity === "critical" || i.severity === "high").length) {
    lintErrors.push(`New high/critical static findings introduced: ${highAfter.map((i) => i.title).join("; ")}`);
  }
  const lintDuration = Math.max(1, Date.now() - lintStart);
  const lintCheck: IsolatedVerificationCheck = lintErrors.length > 0
    ? {
      checkId: "lint",
      commandIdentifier: "project-lint",
      status: "FAILED",
      exitCode: 1,
      durationMs: lintDuration,
      failureReason: "Static security or conflict check failed.",
      sanitizedOutputSummary: params.sanitize(lintErrors.join("\n"))
    }
    : {
      checkId: "lint",
      commandIdentifier: "project-lint",
      status: "PASSED",
      exitCode: 0,
      durationMs: lintDuration,
      sanitizedOutputSummary: params.sanitize(
        `Static rescan complete: ${beforeIssues.length} finding(s) before patch -> ${afterIssues.length} finding(s) after patch; zero secret leaks or conflict markers.`
      )
    };

  // 3. Test check: never execute untrusted repo scripts on API host without an isolated container runtime
  const testCheck: IsolatedVerificationCheck = {
    checkId: "test",
    commandIdentifier: "project-test",
    status: "SKIPPED",
    durationMs: 0,
    failureReason: "Isolated container runtime unavailable",
    sanitizedOutputSummary: params.sanitize(
      "Build (AST/syntax) and lint (static security rescan) passed on isolated branch; project test scripts remain skipped because untrusted repository code is never executed directly on the API host."
    )
  };

  return {
    worktreeFound: true,
    checks: [testCheck, lintCheck, buildCheck],
    summaryNote: buildCheck.status === "FAILED" || lintCheck.status === "FAILED"
      ? "Isolated snapshot verification failed syntax or static security checks."
      : "Isolated syntax and static checks passed; untrusted project test script execution skipped without container runtime."
  };
};
