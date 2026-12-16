import { z } from "zod";
import { ImportManifest } from "../models/import-manifest.model.js";
import { ProjectArchitecture } from "../models/project-architecture.model.js";
import { ProjectFile } from "../models/project-file.model.js";
import { AppError } from "../utils/app-error.js";
import { classifyExclusionReason, decodeRepositoryFileContent, normalizeRepositoryPath } from "../utils/repository-input.js";
import {
  githubGet,
  parsePublicGitHubRepositoryUrl,
  readJson
} from "./github-repository.service.js";
import { getOwnedProject, indexProjectFiles } from "./project.service.js";
import { queueAutoAnalysisJob } from "./project-import.service.js";

const repoMetaSchema = z.object({
  default_branch: z.string(),
  description: z.string().nullable().optional(),
  stargazers_count: z.number().optional(),
  open_issues_count: z.number().optional(),
  pushed_at: z.string().optional(),
  private: z.boolean().optional()
});

const branchesSchema = z.array(z.object({
  name: z.string(),
  commit: z.object({ sha: z.string() }),
  protected: z.boolean().optional()
}));

const commitsSchema = z.array(z.object({
  sha: z.string(),
  html_url: z.string().optional(),
  commit: z.object({
    message: z.string(),
    author: z.object({
      name: z.string().optional(),
      date: z.string().optional()
    }).optional()
  })
}));

const pullsSchema = z.array(z.object({
  number: z.number(),
  title: z.string(),
  state: z.string(),
  html_url: z.string(),
  user: z.object({ login: z.string() }).nullable().optional(),
  head: z.object({ ref: z.string(), sha: z.string() }).optional(),
  base: z.object({ ref: z.string() }).optional(),
  created_at: z.string(),
  updated_at: z.string()
}));

const commitDetailSchema = z.object({
  sha: z.string(),
  commit: z.object({
    message: z.string(),
    author: z.object({
      name: z.string().optional(),
      date: z.string().optional()
    }).optional()
  }),
  files: z.array(z.object({
    filename: z.string(),
    status: z.string(),
    additions: z.number().optional(),
    deletions: z.number().optional(),
    changes: z.number().optional()
  })).default([])
});

const compareSchema = z.object({
  status: z.string(),
  ahead_by: z.number().optional(),
  behind_by: z.number().optional(),
  total_commits: z.number().optional(),
  files: z.array(z.object({
    filename: z.string(),
    status: z.string(),
    additions: z.number().optional(),
    deletions: z.number().optional(),
    changes: z.number().optional()
  })).default([])
});

export const getProjectGitHubInsights = async (
  projectId: string,
  ownerId: string,
  requestedBranch?: string
) => {
  const project = await getOwnedProject(projectId, ownerId);
  if (!project.repositoryUrl) {
    throw new AppError(400, "Add a GitHub repository URL to inspect GitHub intelligence", "REPOSITORY_URL_REQUIRED");
  }
  const parsed = parsePublicGitHubRepositoryUrl(project.repositoryUrl);
  const manifest = project.activeGeneration > 0
    ? await ImportManifest.findOne({ ownerId, projectId, generation: project.activeGeneration })
      .select("branch commitSha createdAt")
      .lean()
    : null;

  const repoRes = await githubGet(
    new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}`, "https://api.github.com"),
    "loading repository metadata"
  );
  const repo = await readJson(repoRes, repoMetaSchema, 1_000_000, "repository metadata");
  const activeBranch = requestedBranch?.trim() || manifest?.branch || parsed.branch || repo.default_branch;

  const [branchesRes, commitsRes, pullsRes] = await Promise.all([
    githubGet(
      new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/branches?per_page=20`, "https://api.github.com"),
      "loading repository branches"
    ),
    githubGet(
      new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/commits?sha=${encodeURIComponent(activeBranch)}&per_page=15`, "https://api.github.com"),
      "loading recent commits"
    ),
    githubGet(
      new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/pulls?state=open&per_page=10`, "https://api.github.com"),
      "loading open pull requests"
    )
  ]);

  const [branches, commits, pulls] = await Promise.all([
    readJson(branchesRes, branchesSchema, 2_000_000, "branches"),
    readJson(commitsRes, commitsSchema, 2_000_000, "commits"),
    readJson(pullsRes, pullsSchema, 2_000_000, "pull requests")
  ]);

  const latestCommitSha = commits[0]?.sha;
  const indexedCommitSha = manifest?.commitSha;
  const syncStatus = !indexedCommitSha || !latestCommitSha
    ? "unknown"
    : indexedCommitSha === latestCommitSha
      ? "up_to_date"
      : "updates_available";

  return {
    repository: {
      owner: parsed.owner,
      name: parsed.repository,
      defaultBranch: repo.default_branch,
      activeBranch,
      description: repo.description ?? null,
      stars: repo.stargazers_count ?? 0,
      openIssuesCount: repo.open_issues_count ?? 0,
      pushedAt: repo.pushed_at ?? null
    },
    sync: {
      indexedCommitSha: indexedCommitSha ?? null,
      latestCommitSha: latestCommitSha ?? null,
      status: syncStatus,
      indexedAt: manifest?.createdAt ?? null
    },
    branches: branches.map((b) => ({
      name: b.name,
      commitSha: b.commit.sha,
      protected: Boolean(b.protected)
    })),
    commits: commits.map((c) => ({
      sha: c.sha,
      message: c.commit.message.split(/\r?\n/)[0] ?? c.commit.message,
      author: c.commit.author?.name ?? "Unknown",
      date: c.commit.author?.date ?? null,
      url: c.html_url ?? null
    })),
    pullRequests: pulls.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      author: pr.user?.login ?? "Unknown",
      headBranch: pr.head?.ref ?? null,
      baseBranch: pr.base?.ref ?? null,
      url: pr.html_url,
      updatedAt: pr.updated_at
    }))
  };
};

export const compareProjectGitHubChanges = async (
  projectId: string,
  ownerId: string,
  input: { commitSha?: string; base?: string; head?: string }
) => {
  const project = await getOwnedProject(projectId, ownerId);
  if (!project.repositoryUrl) {
    throw new AppError(400, "Add a GitHub repository URL before comparing commits", "REPOSITORY_URL_REQUIRED");
  }
  const parsed = parsePublicGitHubRepositoryUrl(project.repositoryUrl);

  let changedFiles: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
  }> = [];
  let summary = "";

  if (input.commitSha) {
    const res = await githubGet(
      new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/commits/${encodeURIComponent(input.commitSha)}`, "https://api.github.com"),
      "loading commit diff details"
    );
    const detail = await readJson(res, commitDetailSchema, 4_000_000, "commit details");
    changedFiles = detail.files.map((f) => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions ?? 0,
      deletions: f.deletions ?? 0
    }));
    summary = detail.commit.message.split(/\r?\n/)[0] ?? detail.sha;
  } else if (input.base && input.head) {
    const res = await githubGet(
      new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/compare/${encodeURIComponent(input.base)}...${encodeURIComponent(input.head)}`, "https://api.github.com"),
      "comparing repository refs"
    );
    const cmp = await readJson(res, compareSchema, 4_000_000, "branch comparison");
    changedFiles = cmp.files.map((f) => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions ?? 0,
      deletions: f.deletions ?? 0
    }));
    summary = `${cmp.status} (${cmp.total_commits ?? 0} commit(s))`;
  } else {
    throw new AppError(400, "Provide commitSha or both base and head refs", "INVALID_COMPARE_INPUT");
  }

  const architecture = project.activeGeneration > 0
    ? await ProjectArchitecture.findOne({ ownerId, projectId, generation: project.activeGeneration })
      .select("relationships")
      .lean()
    : null;
  const changedSet = new Set(changedFiles.map((f) => f.filename));
  const impactedDependents = new Set<string>();
  for (const rawRel of architecture?.relationships ?? []) {
    if (!rawRel || typeof rawRel !== "object") continue;
    const rel = rawRel as { source?: unknown; target?: unknown };
    if (typeof rel.target === "string" && changedSet.has(rel.target) && typeof rel.source === "string") {
      impactedDependents.add(rel.source);
    }
  }

  return {
    summary,
    changedFiles,
    impactedDependents: [...impactedDependents].sort()
  };
};

export const syncProjectGitHubRepository = async (
  projectId: string,
  ownerId: string,
  requestedBranch?: string
) => {
  const project = await getOwnedProject(projectId, ownerId);
  if (!project.repositoryUrl) {
    throw new AppError(400, "Add a GitHub repository URL before syncing", "REPOSITORY_URL_REQUIRED");
  }
  if (project.activeGeneration < 1) {
    throw new AppError(409, "Import the repository before running incremental sync", "PROJECT_NOT_INDEXED");
  }
  const parsed = parsePublicGitHubRepositoryUrl(project.repositoryUrl);
  const manifest = await ImportManifest.findOne({
    ownerId,
    projectId,
    generation: project.activeGeneration
  }).select("branch commitSha").lean();
  const branch = requestedBranch?.trim() || manifest?.branch || parsed.branch || "main";

  const branchRes = await githubGet(
    new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/branches/${encodeURIComponent(branch)}`, "https://api.github.com"),
    "loading branch head"
  );
  const branchSchema = z.object({ commit: z.object({ sha: z.string() }) });
  const branchData = await readJson(branchRes, branchSchema, 500_000, "branch head");
  const headSha = branchData.commit.sha;

  if (manifest?.commitSha && manifest.commitSha === headSha) {
    return { upToDate: true, branch, commitSha: headSha, changedCount: 0 };
  }
  if (!manifest?.commitSha) {
    throw new AppError(409, "Active snapshot lacks a baseline commit SHA; run a full repository import", "BASELINE_COMMIT_MISSING");
  }

  const cmpRes = await githubGet(
    new URL(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/compare/${encodeURIComponent(manifest.commitSha)}...${encodeURIComponent(headSha)}`, "https://api.github.com"),
    "comparing baseline commit with latest branch head"
  );
  const cmp = await readJson(cmpRes, compareSchema, 4_000_000, "commit comparison");

  const deletedPaths: string[] = [];
  const changedFiles: { path: string; content: string }[] = [];
  const indexedFiles = await ProjectFile.find({
    ownerId,
    projectId,
    generation: project.activeGeneration
  }).select("filePath").lean();
  const existingSet = new Set(indexedFiles.map((f) => f.filePath));

  for (const file of cmp.files.slice(0, 80)) {
    let normalized: string;
    try {
      normalized = normalizeRepositoryPath(file.filename);
    } catch {
      continue;
    }
    if (file.status === "removed") {
      if (existingSet.has(normalized)) deletedPaths.push(normalized);
      continue;
    }
    if (classifyExclusionReason(normalized)) continue;
    const rawUrl = new URL(
      `/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repository)}/${headSha}/${normalized.split("/").map(encodeURIComponent).join("/")}`,
      "https://raw.githubusercontent.com"
    );
    const rawRes = await githubGet(rawUrl, `downloading ${normalized}`);
    const bytes = new Uint8Array(await rawRes.arrayBuffer());
    const content = decodeRepositoryFileContent(bytes);
    if (content !== null) {
      changedFiles.push({ path: normalized, content });
    }
  }

  if (changedFiles.length === 0 && deletedPaths.length === 0) {
    return { upToDate: true, branch, commitSha: headSha, changedCount: 0 };
  }

  const indexed = await indexProjectFiles(projectId, ownerId, changedFiles, {
    incremental: true,
    deletedPaths,
    sourceType: "github",
    discovery: {
      resolvedBranch: branch,
      commitSha: headSha
    }
  });
  const jobId = await queueAutoAnalysisJob(projectId, ownerId, "github", indexed.generation);
  return {
    upToDate: false,
    branch,
    commitSha: headSha,
    changedCount: changedFiles.length + deletedPaths.length,
    generation: indexed.generation,
    jobId
  };
};
