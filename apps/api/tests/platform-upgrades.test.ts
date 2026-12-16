import { deflateRawSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import request from "supertest";
import { createApp } from "../src/app.js";
import { User } from "../src/models/user.model.js";
import { Project } from "../src/models/project.model.js";
import { ProjectFile } from "../src/models/project-file.model.js";
import { CodeChunk } from "../src/models/code-chunk.model.js";
import { ProjectArchitecture } from "../src/models/project-architecture.model.js";
import { ImportManifest } from "../src/models/import-manifest.model.js";
import { AnalysisJob } from "../src/models/analysis-job.model.js";
import { ProjectConversation } from "../src/models/project-conversation.model.js";
import { ProjectMessage } from "../src/models/project-message.model.js";
import { EngineeringIssue } from "../src/models/engineering-issue.model.js";
import { FixProposal } from "../src/models/fix-proposal.model.js";
import { VerificationRun } from "../src/models/verification-run.model.js";
import { createHash } from "node:crypto";
import { createTwoFilesPatch } from "diff";
import { embedChunks } from "../src/services/embedding.service.js";
import { aiProvider } from "../src/services/ai-provider.js";
import { extractZipArchiveFiles } from "../src/services/zip-import.service.js";
import { analyzeProjectFiles } from "../src/services/project-architecture.service.js";
import { clearMonitoringForTest } from "../src/services/monitoring.service.js";
import { isPathIgnoredByGitignore, parseGitignoreRules } from "../src/utils/repository-input.js";

vi.mock("../src/services/embedding.service.js", () => ({
  embedChunks: vi.fn(async (chunks: unknown[]) => chunks.map(() => [0.1, 0.2, 0.3])),
  retryEmbeddingOperation: vi.fn(async (operation: () => Promise<unknown>) => operation())
}));

vi.mock("../src/services/ai-provider.js", () => ({
  aiProvider: {
    name: "ollama",
    createChatModel: vi.fn(),
    createEmbeddingModel: vi.fn(),
    checkHealth: vi.fn()
  }
}));

const buildZipBuffer = (entries: { name: string; data: Buffer | string; deflate?: boolean }[]): Buffer => {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const raw = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
    const compressed = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;
    const nameBuf = Buffer.from(entry.name, "utf8");

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localChunks.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralChunks.push(central);

    offset += local.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, centralDir, eocd]);
};

const app = createApp();
let database: MongoMemoryServer;

beforeAll(async () => {
  database = await MongoMemoryServer.create();
  await mongoose.connect(database.getUri());
});

afterEach(async () => {
  clearMonitoringForTest();
  await Promise.all([
    User.deleteMany({}),
    Project.deleteMany({}),
    ProjectFile.deleteMany({}),
    CodeChunk.deleteMany({}),
    ProjectArchitecture.deleteMany({}),
    ImportManifest.deleteMany({}),
    AnalysisJob.deleteMany({}),
    ProjectConversation.deleteMany({}),
    ProjectMessage.deleteMany({}),
    EngineeringIssue.deleteMany({}),
    FixProposal.deleteMany({}),
    VerificationRun.deleteMany({})
  ]);
  vi.unstubAllGlobals();
  vi.mocked(embedChunks).mockClear();
  vi.mocked(aiProvider.createChatModel).mockReset();
  vi.mocked(aiProvider.checkHealth).mockReset();
});

afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});

const registerAgent = async (email: string) => {
  const agent = request.agent(app);
  await agent.post("/api/auth/register").send({
    name: "Upgrade Engineer",
    email,
    password: "correct-horse-battery"
  }).expect(201);
  return agent;
};

describe("NEXUS platform upgrades", () => {
  it("validates ObjectId route params and supports project & conversation update/delete with isolation", async () => {
    const owner = await registerAgent(`crud-owner-${crypto.randomUUID()}@example.com`);
    const stranger = await registerAgent(`crud-stranger-${crypto.randomUUID()}@example.com`);

    await owner.get("/api/projects/not-an-object-id").expect(400);
    await owner.get("/api/missions/invalid-mission-id").expect(400);

    const created = await owner.post("/api/projects").send({ name: "Original Name" }).expect(201);
    const projectId = created.body.data.project.id as string;

    const updated = await owner
      .patch(`/api/projects/${projectId}`)
      .send({ name: "Renamed Platform" })
      .expect(200);
    expect(updated.body.data.project.name).toBe("Renamed Platform");

    await owner.post(`/api/projects/${projectId}/index`).send({
      files: [{ path: "src/index.ts", content: "export const ok = true;\n" }]
    }).expect(200);

    const conv = await owner.post(`/api/projects/${projectId}/conversations`).send({ title: "Thread 1" }).expect(201);
    const conversationId = conv.body.data.conversation.id as string;
    await owner.delete(`/api/projects/${projectId}/conversations/${conversationId}`).expect(204);
    const convList = await owner.get(`/api/projects/${projectId}/conversations`).expect(200);
    expect(convList.body.data.conversations).toHaveLength(0);

    await stranger.delete(`/api/projects/${projectId}`).expect(404);
    await owner.delete(`/api/projects/${projectId}`).expect(204);
    expect(await Project.countDocuments({ _id: projectId })).toBe(0);
    expect(await ProjectFile.countDocuments({ projectId })).toBe(0);
    expect(await CodeChunk.countDocuments({ projectId })).toBe(0);
  });

  it("respects .gitignore rules and builds enhanced API/database/AI/entry-point architecture intelligence", () => {
    const rules = parseGitignoreRules("logs/\n*.tmp\n!important.tmp\n");
    expect(isPathIgnoredByGitignore("logs/app.log", rules)).toBe(true);
    expect(isPathIgnoredByGitignore("scratch.tmp", rules)).toBe(true);
    expect(isPathIgnoredByGitignore("important.tmp", rules)).toBe(false);

    const zip = buildZipBuffer([
      { name: "repo/.gitignore", data: "generated/\n" },
      { name: "repo/generated/schema.ts", data: "export const ignored = true;" },
      { name: "repo/src/server.ts", data: "export const started = true;" }
    ]);
    const discovery = extractZipArchiveFiles(zip);
    expect(discovery.files.map((f) => f.path)).toEqual(["src/server.ts"]);
    expect(discovery.manifestEntries).toContainEqual(expect.objectContaining({
      filePath: "generated/schema.ts",
      status: "excluded",
      reason: "Excluded by .gitignore rule"
    }));

    const arch = analyzeProjectFiles([
      { path: "apps/api/src/server.ts", content: 'import "./routes/orders.js";\nconsole.log("up");' },
      { path: "apps/api/src/routes/orders.ts", content: 'import { Order } from "../models/order.model.js";\nrouter.get("/api/orders", () => Order);' },
      { path: "apps/api/src/models/order.model.ts", content: 'export const Order = model("Order", {});' },
      { path: "apps/api/src/services/ai.ts", content: 'import { ChatOllama } from "@langchain/ollama";\nexport const m = ChatOllama;' },
      { path: "apps/web/src/pages/OrdersPage.tsx", content: 'export const load = () => fetch("/api/orders");' },
      { path: "apps/web/src/utils/orphan.ts", content: "export const unused = 1;" }
    ]);

    expect(arch.summary.entryPoints).toContainEqual({ filePath: "apps/api/src/server.ts", kind: "api_server" });
    expect(arch.summary.apiMappings).toContainEqual(expect.objectContaining({
      method: "GET",
      path: "/api/orders",
      clientFile: "apps/web/src/pages/OrdersPage.tsx",
      serverFile: "apps/api/src/routes/orders.ts"
    }));
    expect(arch.summary.databaseMappings).toContainEqual(expect.objectContaining({
      modelName: "Order",
      modelFile: "apps/api/src/models/order.model.ts",
      consumerFiles: ["apps/api/src/routes/orders.ts"]
    }));
    expect(arch.summary.aiIntegrations).toContainEqual(expect.objectContaining({
      filePath: "apps/api/src/services/ai.ts",
      providers: ["LangChain", "Ollama"]
    }));
    expect(arch.summary.disconnectedNodes).toContain("apps/web/src/utils/orphan.ts");
  });

  it("tracks runtime monitoring telemetry, error ingestion, and log stack-trace debugging", async () => {
    vi.mocked(aiProvider.checkHealth).mockResolvedValue({
      provider: "ollama",
      connected: true,
      chatModel: { name: "qwen3:8b", available: true },
      embeddingModel: { name: "nomic-embed-text", available: false, capable: false }
    });
    const healthRes = await request(app).get("/api/ai/health").expect(503);
    expect(healthRes.body.data.healthState).toBe("configuration_required");

    const owner = await registerAgent(`mon-${crypto.randomUUID()}@example.com`);
    const created = await owner.post("/api/projects").send({ name: "Monitored App" }).expect(201);
    const projectId = created.body.data.project.id as string;

    await owner.post(`/api/projects/${projectId}/index`).send({
      files: [{ path: "src/auth.ts", content: "export function login() { throw new Error('boom'); }\n" }]
    }).expect(200);

    await owner.post("/api/monitoring/errors").send({
      route: "/projects/1/chat",
      message: "Error with token=super-secret-value-1234",
      severity: "high"
    }).expect(201);

    const overviewRes = await owner.get("/api/monitoring/overview").expect(200);
    expect(overviewRes.body.data.requests.totalObserved).toBeGreaterThanOrEqual(1);
    expect(overviewRes.body.data.errors.recent[0].message).not.toContain("super-secret-value-1234");
    expect(overviewRes.body.data.errors.recent[0].message).toContain("[REDACTED]");

    vi.mocked(aiProvider.createChatModel).mockReturnValue({
      invoke: vi.fn().mockRejectedValue(new Error("model offline"))
    } as never);

    const debugRes = await owner.post(`/api/projects/${projectId}/debug/analyze-logs`).send({
      logs: [
        "2026-12-16T10:00:00Z ERROR TypeError: Cannot read properties of undefined at password=\"abc123456\"",
        "    at login (src/auth.ts:1:15)"
      ].join("\n")
    }).expect(200);

    expect(debugRes.body.data.errorGroupCount).toBe(1);
    expect(debugRes.body.data.aiStatus).toBe("deterministic_fallback");
    expect(debugRes.body.data.matchedFiles[0].filePath).toBe("src/auth.ts");
    expect(debugRes.body.data.groups[0].signature).not.toContain("abc123456");
  });

  it("discovers test files & coverage gaps, drafts tests, and exports patch bundles", async () => {
    const owner = await registerAgent(`test-engine-${crypto.randomUUID()}@example.com`);
    const created = await owner.post("/api/projects").send({ name: "Test Engine App" }).expect(201);
    const projectId = created.body.data.project.id as string;

    await owner.post(`/api/projects/${projectId}/index`).send({
      files: [
        { path: "package.json", content: '{"devDependencies":{"vitest":"^5.0.0"}}' },
        { path: "src/services/orders.service.ts", content: "export function createOrder() { return true; }\n" },
        { path: "src/services/auth.service.ts", content: "export function login() { return true; }\n" },
        { path: "tests/auth.service.test.ts", content: 'import "../src/services/auth.service.js";\nit("works", () => {});\n' }
      ]
    }).expect(200);

    const sumRes = await owner.get(`/api/projects/${projectId}/testing/summary`).expect(200);
    expect(sumRes.body.data.frameworks).toContain("Vitest");
    expect(sumRes.body.data.testFiles).toHaveLength(1);
    expect(sumRes.body.data.coveredSourceCount).toBe(1);
    expect(sumRes.body.data.coverageGaps.map((g: { filePath: string }) => g.filePath))
      .toContain("src/services/orders.service.ts");

    vi.mocked(aiProvider.createChatModel).mockReturnValue({
      invoke: vi.fn().mockResolvedValue({
        content: JSON.stringify({
          testFilePath: "tests/orders.service.test.ts",
          framework: "Vitest",
          rationale: "Covers createOrder return contract.",
          testCode: 'import { createOrder } from "../src/services/orders.service";\nit("creates", () => expect(createOrder()).toBe(true));'
        })
      })
    } as never);

    const genRes = await owner.post(`/api/projects/${projectId}/testing/generate`).send({
      filePath: "src/services/orders.service.ts"
    }).expect(201);
    expect(genRes.body.data.executed).toBe(false);
    expect(genRes.body.data.testFilePath).toBe("tests/orders.service.test.ts");

    const proposal = await FixProposal.create({
      proposalId: crypto.randomUUID(),
      findingKey: "issue:run:finding",
      projectId,
      userId: (await User.findOne({}))!._id,
      findingId: "finding",
      runId: "run",
      finding: {
        title: "Sample fix",
        category: "code_quality",
        severity: "low",
        description: "desc",
        recommendation: "rec",
        evidence: []
      },
      targetGeneration: 1,
      targetRevision: "rev",
      changes: [{
        filePath: "src/services/orders.service.ts",
        language: "typescript",
        originalContent: "a",
        proposedContent: "b",
        originalHash: "h1",
        proposedHash: "h2",
        patch: "--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b\n"
      }],
      status: "AWAITING_APPROVAL",
      validationStatus: "VALID",
      approvalStatus: "PENDING"
    });

    const exportRes = await owner
      .get(`/api/projects/${projectId}/fix-proposals/${proposal.proposalId}/export`)
      .expect(200);
    expect(exportRes.body.data.branchName).toMatch(/^nexus\/fix-/);
    expect(exportRes.body.data.patch).toContain("+b");
  });

  it("provides GitHub insights, commit impact comparison, and incremental sync", async () => {
    const owner = await registerAgent(`gh-${crypto.randomUUID()}@example.com`);
    const created = await owner.post("/api/projects").send({
      name: "GitHub App",
      repositoryUrl: "https://github.com/acme/demo"
    }).expect(201);
    const projectId = created.body.data.project.id as string;

    await owner.post(`/api/projects/${projectId}/index`).send({
      files: [
        { path: "src/auth.ts", content: "export const v = 1;\n" },
        { path: "src/app.ts", content: 'import { v } from "./auth.js";\nexport const app = v;\n' }
      ]
    }).expect(200);

    await ImportManifest.updateOne(
      { projectId, generation: 1 },
      { $set: { branch: "main", commitSha: "1111111111111111111111111111111111111111" } }
    );

    vi.stubGlobal("fetch", vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === "/repos/acme/demo") {
        return new Response(JSON.stringify({ default_branch: "main", stargazers_count: 12 }), { status: 200 });
      }
      if (url.pathname === "/repos/acme/demo/branches") {
        return new Response(JSON.stringify([{ name: "main", commit: { sha: "2222222222222222222222222222222222222222" } }]), { status: 200 });
      }
      if (url.pathname === "/repos/acme/demo/commits") {
        return new Response(JSON.stringify([{
          sha: "2222222222222222222222222222222222222222",
          commit: { message: "Update auth", author: { name: "Ada" } }
        }]), { status: 200 });
      }
      if (url.pathname === "/repos/acme/demo/pulls") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.pathname === "/repos/acme/demo/commits/2222222222222222222222222222222222222222") {
        return new Response(JSON.stringify({
          sha: "2222222222222222222222222222222222222222",
          commit: { message: "Update auth" },
          files: [{ filename: "src/auth.ts", status: "modified", additions: 1, deletions: 1 }]
        }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }));

    const insights = await owner.get(`/api/projects/${projectId}/github/insights`).expect(200);
    expect(insights.body.data.sync.status).toBe("updates_available");

    const compare = await owner
      .get(`/api/projects/${projectId}/github/compare?commitSha=2222222222222222222222222222222222222222`)
      .expect(200);
    expect(compare.body.data.impactedDependents).toEqual(["src/app.ts"]);
  });

  it("applies approved proposals to an isolated git branch, runs AST/static verification, and supports rollback", async () => {
    const owner = await registerAgent(`sandbox-${crypto.randomUUID()}@example.com`);
    const me = await owner.get("/api/auth/me").expect(200);
    const ownerId = me.body.data.user.id as string;
    const created = await owner.post("/api/projects").send({ name: "Sandbox Project" }).expect(201);
    const projectId = created.body.data.project.id as string;

    const originalCode = "export function parseInput(raw: string) {\n  return eval(raw);\n}\n";
    const fixedCode = "export function parseInput(raw: string) {\n  return JSON.parse(raw);\n}\n";
    await owner.post(`/api/projects/${projectId}/index`).send({
      files: [{ path: "src/parser.ts", content: originalCode }]
    }).expect(200);

    const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
    const proposalId = crypto.randomUUID();
    const patch = createTwoFilesPatch("src/parser.ts", "src/parser.ts", originalCode, fixedCode, "indexed original", "proposed change", { context: 3 });

    await FixProposal.create({
      proposalId,
      findingKey: "eval-key",
      projectId,
      userId: ownerId,
      findingId: "eval-finding",
      runId: "run-1",
      finding: {
        title: "Dynamic eval usage",
        category: "security",
        severity: "high",
        description: "eval() executes untrusted strings",
        recommendation: "Use JSON.parse",
        evidence: [{ filePath: "src/parser.ts", startLine: 2, endLine: 2, quote: "return eval(raw);" }]
      },
      targetGeneration: 1,
      targetRevision: "gen-1",
      changes: [{
        filePath: "src/parser.ts",
        language: "typescript",
        originalContent: originalCode,
        proposedContent: fixedCode,
        originalHash: sha(originalCode),
        proposedHash: sha(fixedCode),
        patch
      }],
      status: "APPROVED",
      validationStatus: "VALID",
      approvalStatus: "APPROVED"
    });

    const applied = await owner
      .post(`/api/projects/${projectId}/fix-proposals/${proposalId}/apply`)
      .send({ mode: "isolated_branch" })
      .expect(200);

    expect(applied.body.data.proposal.status).toBe("APPLIED");
    expect(applied.body.data.worktree.branchName).toContain("nexus-fix/");
    expect(applied.body.data.proposal.applicationResult.repositoryRevision).toMatch(/^nexus-fix\//);
    expect((await ProjectFile.findOne({ projectId, filePath: "src/parser.ts" }))?.content).toBe(originalCode);

    const verified = await owner
      .post(`/api/projects/${projectId}/fix-proposals/${proposalId}/verifications`)
      .send({})
      .expect(201);

    const checks = verified.body.data.run.checks as Array<{ checkId: string; status: string }>;
    expect(checks.find((c) => c.checkId === "build")?.status).toBe("PASSED");
    expect(checks.find((c) => c.checkId === "lint")?.status).toBe("PASSED");
    expect(checks.find((c) => c.checkId === "test")?.status).toBe("SKIPPED");
    expect(verified.body.data.run.status).toBe("PARTIAL");

    const rolledBack = await owner
      .post(`/api/projects/${projectId}/fix-proposals/${proposalId}/rollback`)
      .send({})
      .expect(200);

    expect(rolledBack.body.data.proposal.status).toBe("APPROVED");
    expect(rolledBack.body.data.proposal.applicationResult.rollbackStatus).toBe("SUCCEEDED");
    expect(rolledBack.body.data.rollback.restoredFiles).toEqual(["src/parser.ts"]);

    // Verify invalid syntax patch triggers FAILED build check
    const brokenCode = "export function parseInput(raw: string {\n  return JSON.parse(raw));\n}\n";
    const brokenProposalId = crypto.randomUUID();
    const brokenPatch = createTwoFilesPatch("src/parser.ts", "src/parser.ts", originalCode, brokenCode, "indexed original", "proposed change", { context: 3 });
    await FixProposal.create({
      proposalId: brokenProposalId,
      findingKey: "broken-syntax",
      projectId,
      userId: ownerId,
      findingId: "broken-finding",
      runId: "run-2",
      finding: {
        title: "Broken syntax test",
        category: "code_quality",
        severity: "low",
        description: "Broken syntax",
        recommendation: "Fix syntax",
        evidence: [{ filePath: "src/parser.ts", startLine: 1, endLine: 1, quote: "export function parseInput" }]
      },
      targetGeneration: 1,
      targetRevision: "gen-1",
      changes: [{
        filePath: "src/parser.ts",
        language: "typescript",
        originalContent: originalCode,
        proposedContent: brokenCode,
        originalHash: sha(originalCode),
        proposedHash: sha(brokenCode),
        patch: brokenPatch
      }],
      status: "APPROVED",
      validationStatus: "VALID",
      approvalStatus: "APPROVED"
    });

    await owner
      .post(`/api/projects/${projectId}/fix-proposals/${brokenProposalId}/apply`)
      .send({ mode: "isolated_branch" })
      .expect(200);

    const failedVerify = await owner
      .post(`/api/projects/${projectId}/fix-proposals/${brokenProposalId}/verifications`)
      .send({})
      .expect(201);

    expect(failedVerify.body.data.run.status).toBe("FAILED");
    const failedBuild = (failedVerify.body.data.run.checks as Array<{ checkId: string; status: string }>)
      .find((c) => c.checkId === "build");
    expect(failedBuild?.status).toBe("FAILED");
  });
});
