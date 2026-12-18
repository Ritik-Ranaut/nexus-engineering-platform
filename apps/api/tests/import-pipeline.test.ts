import { deflateRawSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import request from "supertest";
import { createApp } from "../src/app.js";
import { User } from "../src/models/user.model.js";
import { Project } from "../src/models/project.model.js";
import { CodeChunk } from "../src/models/code-chunk.model.js";
import { ProjectFile } from "../src/models/project-file.model.js";
import { ProjectArchitecture } from "../src/models/project-architecture.model.js";
import { ImportManifest } from "../src/models/import-manifest.model.js";
import { AnalysisJob } from "../src/models/analysis-job.model.js";
import { AnalysisRun } from "../src/models/analysis-run.model.js";
import { EngineeringIssue } from "../src/models/engineering-issue.model.js";
import { EngineeringReport } from "../src/models/engineering-report.model.js";
import { embedChunks } from "../src/services/embedding.service.js";
import { aiProvider } from "../src/services/ai-provider.js";
import { extractZipArchiveFiles } from "../src/services/zip-import.service.js";
import { runStaticAnalysis } from "../src/services/static-analyzer.service.js";
import { analyzeProjectFiles } from "../src/services/project-architecture.service.js";
import { fetchGitHubRepositoryFilesViaApi } from "../src/services/github-repository.service.js";
import { recoverInterruptedProjectIndexing } from "../src/services/project.service.js";
import { startZipImport } from "../src/services/project-import.service.js";
import {
  plannerOutputSchema,
  reviewerOutputSchema,
  specialistFinalSchema,
  specialistTurnSchema
} from "../src/agents/agent-output.schemas.js";
import { reportNarrativeSchema } from "../src/validators/report.validators.js";

vi.mock("../src/services/embedding.service.js", () => ({
  embedChunks: vi.fn(),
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
  await Promise.all([
    User.deleteMany({}),
    Project.deleteMany({}),
    CodeChunk.deleteMany({}),
    ProjectFile.deleteMany({}),
    ProjectArchitecture.deleteMany({}),
    ImportManifest.deleteMany({}),
    AnalysisJob.deleteMany({}),
    AnalysisRun.deleteMany({}),
    EngineeringIssue.deleteMany({}),
    EngineeringReport.deleteMany({})
  ]);
  vi.unstubAllGlobals();
  vi.mocked(embedChunks).mockReset();
  vi.mocked(aiProvider.createChatModel).mockReset();
  vi.mocked(aiProvider.createEmbeddingModel).mockReset();
  vi.mocked(aiProvider.checkHealth).mockReset();
});

afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});

const register = async (agent: ReturnType<typeof request.agent>, email: string) =>
  agent.post("/api/auth/register").send({
    name: "Pipeline Engineer",
    email,
    password: "correct-horse-battery"
  }).expect(201);

describe("ZIP import, manifest verification, static analysis, and auto-analysis pipeline", () => {
  it("extracts deflated ZIP archives, unwraps root folders, tracks exclusions, and blocks ZIP Slip", () => {
    const validZip = buildZipBuffer([
      { name: "nexus-sample-main/package.json", data: '{"dependencies":{"express":"^4.18.0","react":"^18.0.0"}}', deflate: true },
      { name: "nexus-sample-main/apps/api/src/routes/users.ts", data: 'app.get("/api/users", () => {});', deflate: true },
      { name: "nexus-sample-main/apps/web/src/App.tsx", data: 'fetch("/api/users");', deflate: true },
      { name: "nexus-sample-main/.env", data: "JWT_SECRET=secret-value" },
      { name: "nexus-sample-main/node_modules/pkg/index.js", data: "module.exports = 1;" },
      { name: "nexus-sample-main/.env.example", data: "PORT=4000\n" }
    ]);

    const discovery = extractZipArchiveFiles(validZip);
    expect(discovery.totalDiscovered).toBe(6);
    expect(discovery.files.map((f) => f.path)).toEqual([
      "package.json",
      "apps/api/src/routes/users.ts",
      "apps/web/src/App.tsx",
      ".env.example"
    ]);
    expect(discovery.manifestEntries.filter((e) => e.status === "excluded")).toHaveLength(2);

    const slipZip = buildZipBuffer([
      { name: "../../evil.ts", data: "export const pwn = true;" }
    ]);
    expect(() => extractZipArchiveFiles(slipZip)).toThrow(/relative and cannot traverse/);
    expect(() => extractZipArchiveFiles(Buffer.from("not-a-zip"))).toThrow(/valid ZIP archive/);
  });

  it("uploads a ZIP project via API, builds an ImportManifest, detects stack/APIs, and exposes manifest & job", async () => {
    vi.mocked(embedChunks).mockImplementation(async (chunks) =>
      chunks.map(() => [0.1, 0.2, 0.3])
    );
    const owner = request.agent(app);
    await register(owner, `zip-${crypto.randomUUID()}@example.com`);
    const created = await owner.post("/api/projects").send({ name: "ZIP Monorepo" }).expect(201);
    const projectId = created.body.data.project.id as string;

    const zipPayload = buildZipBuffer([
      { name: "demo-main/package.json", data: '{"dependencies":{"express":"^4.21.0","react":"^18.3.0","mongoose":"^8.9.0"}}', deflate: true },
      { name: "demo-main/apps/api/src/routes/orders.ts", data: 'router.post("/api/orders", (req, res) => { eval(req.body.code); });', deflate: true },
      { name: "demo-main/apps/api/src/models/order.model.ts", data: 'export const Order = model("Order", schema);', deflate: true },
      { name: "demo-main/apps/web/src/OrdersPage.tsx", data: 'export async function load() { return fetch("/api/orders"); }', deflate: true },
      { name: "demo-main/.env", data: "PASSWORD=should-be-excluded" }
    ]);

    const importRes = await owner
      .post(`/api/projects/${projectId}/import/zip`)
      .set("Content-Type", "application/zip")
      .send(zipPayload)
      .expect(202);

    expect(importRes.body.data.filesEligible).toBe(4);
    expect(importRes.body.data.filesDiscovered).toBe(5);

    await vi.waitFor(async () => {
      const mRes = await owner.get(`/api/projects/${projectId}/manifest`).expect(200);
      expect(mRes.body.data.manifest?.integrityStatus).toBe("verified");
      expect(mRes.body.data.job?.status).toBe("COMPLETED");
    });

    const manifestRes = await owner.get(`/api/projects/${projectId}/manifest`).expect(200);
    expect(manifestRes.body.data.manifest.counts).toMatchObject({
      totalDiscovered: 5,
      indexedCount: 4,
      excludedCount: 1,
      failedCount: 0
    });
    expect(manifestRes.body.data.manifest.detectedStack.frameworks).toEqual(
      expect.arrayContaining(["Express", "React", "MongoDB / Mongoose"])
    );
    expect(manifestRes.body.data.manifest.detectedStack.workspaces).toEqual(
      expect.arrayContaining(["apps/api", "apps/web"])
    );

    const issuesRes = await owner.get(`/api/projects/${projectId}/issues`).expect(200);
    expect(issuesRes.body.data.issues.some((i: { title: string }) => i.title.includes("eval()"))).toBe(true);

    const graphRes = await owner.get(`/api/projects/${projectId}/architecture/graph`).expect(200);
    expect(graphRes.body.data.graph.summary.apiEndpoints).toContainEqual(
      expect.objectContaining({ method: "POST", path: "/api/orders" })
    );
    expect(graphRes.body.data.graph.summary.apiCalls).toContainEqual(
      expect.objectContaining({ path: "/api/orders" })
    );
    expect(graphRes.body.data.graph.summary.databaseModels).toContainEqual(
      expect.objectContaining({ name: "Order", kind: "mongoose" })
    );
  });

  it("recovers project indexingStatus cleanly when an invalid or corrupted ZIP upload is rejected", async () => {
    vi.mocked(embedChunks).mockImplementation(async (chunks) =>
      chunks.map(() => [0.1, 0.2, 0.3])
    );
    const owner = request.agent(app);
    await register(owner, `zip-recover-${crypto.randomUUID()}@example.com`);
    const created = await owner.post("/api/projects").send({ name: "ZIP Recovery" }).expect(201);
    const projectId = created.body.data.project.id as string;

    await owner
      .post(`/api/projects/${projectId}/import/zip`)
      .set("Content-Type", "application/zip")
      .send(Buffer.from("corrupted-not-a-zip-archive"))
      .expect(400);

    const afterFailure = await owner.get(`/api/projects/${projectId}`).expect(200);
    expect(afterFailure.body.data.project.indexingStatus).toBe("failed");

    const validZip = buildZipBuffer([
      { name: "src/index.ts", data: "export const recovered = true;\n" }
    ]);
    await owner
      .post(`/api/projects/${projectId}/import/zip`)
      .set("Content-Type", "application/zip")
      .send(validZip)
      .expect(202);

    await vi.waitFor(async () => {
      const p = await owner.get(`/api/projects/${projectId}`).expect(200);
      expect(p.body.data.project.indexingStatus).toBe("ready");
    });
  });

  it("runs deterministic static checks across security, code quality, testing, and documentation", () => {
    const files = [
      { path: "package.json", content: '{"name":"app"}' },
      { path: "src/a.ts", content: "export const a = eval('1+1');" },
      { path: "src/b.ts", content: "try { work(); } catch (e) {}" },
      { path: "src/c.tsx", content: "export const C = () => <div dangerouslySetInnerHTML={{ __html: x }} />;" },
      { path: "src/d.ts", content: 'const token = "[REDACTED]";\nexport const d = token;' },
      { path: "src/e.ts", content: "export const e = 1;" }
    ];
    const arch = analyzeProjectFiles(files);
    const issues = runStaticAnalysis(files, arch.stack, "static-test-run");
    const titles = issues.map((i) => i.title);
    expect(titles).toEqual(expect.arrayContaining([
      expect.stringMatching(/eval\(\)/),
      expect.stringMatching(/Empty catch/),
      expect.stringMatching(/DOM XSS/),
      expect.stringMatching(/Hardcoded secret/),
      expect.stringMatching(/No automated test/),
      expect.stringMatching(/README/)
    ]));
  });

  it("resolves GitHub tag URLs via GitHub API and rejects IP-literal SSRF destinations", async () => {
    const commitSha = "c".repeat(40);
    const treeSha = "d".repeat(40);
    vi.stubGlobal("fetch", vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === "/repos/acme/tagged") {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (url.pathname === "/repos/acme/tagged/branches/v1.0.0") {
        return new Response(null, { status: 404 });
      }
      if (url.pathname === "/repos/acme/tagged/git/ref/tags/v1.0.0") {
        return new Response(JSON.stringify({ object: { sha: commitSha, type: "commit" } }), { status: 200 });
      }
      if (url.pathname === `/repos/acme/tagged/git/commits/${commitSha}`) {
        return new Response(JSON.stringify({ sha: commitSha, tree: { sha: treeSha } }), { status: 200 });
      }
      if (url.pathname === `/repos/acme/tagged/git/trees/${treeSha}`) {
        return new Response(JSON.stringify({
          truncated: false,
          tree: [{ path: "README.md", type: "blob", mode: "100644", size: 10 }]
        }), { status: 200 });
      }
      if (url.hostname === "raw.githubusercontent.com") {
        return new Response("# v1.0.0\n", { status: 200, headers: { "content-length": "9" } });
      }
      return new Response(null, { status: 404 });
    }));

    const files = await fetchGitHubRepositoryFilesViaApi("https://github.com/acme/tagged/tree/v1.0.0");
    expect(files).toEqual([{ path: "README.md", content: "# v1.0.0\n" }]);
    await expect(fetchGitHubRepositoryFilesViaApi("https://127.0.0.1/acme/tagged"))
      .rejects.toMatchObject({ code: "UNSUPPORTED_REPOSITORY_HOST" });
  });

  it("executes the complete automatic post-import AI analysis and health report pipeline, and recovers interrupted jobs", async () => {
    vi.mocked(embedChunks).mockImplementation(async (chunks) =>
      chunks.map(() => [0.1, 0.2, 0.3])
    );
    vi.mocked(aiProvider.createEmbeddingModel).mockReturnValue({
      embedQuery: vi.fn().mockResolvedValue([0.1, 0.2, 0.3])
    } as never);
    vi.mocked(aiProvider.createChatModel).mockReturnValue({
      invoke: vi.fn(async () => ({
        content: JSON.stringify({ executiveSummary: "Project summary based on confirmed findings." })
      })),
      withStructuredOutput: vi.fn((schema: unknown) => ({
        invoke: vi.fn(async () => {
          if (schema === plannerOutputSchema) {
            return { selectedAgents: ["security"], rationale: "Security check." };
          }
          if (schema === specialistTurnSchema) {
            return {
              toolCalls: [],
              findings: [{
                category: "security",
                severity: "high",
                title: "Unvalidated token flag",
                description: "Token flag is hardcoded true.",
                reasoningSummary: "Line 1 sets authEnabled = true directly.",
                affectedFiles: ["src/auth.ts"],
                evidence: [{
                  filePath: "src/auth.ts",
                  startLine: 1,
                  endLine: 1,
                  quote: "export const authEnabled = true;",
                  explanation: "Hardcoded boolean bypasses config."
                }],
                recommendation: "Read authEnabled from validated environment config.",
                confidence: 0.9
              }],
              summary: "Found 1 security issue."
            };
          }
          if (schema === specialistFinalSchema) return { findings: [], summary: "Done." };
          if (schema === reviewerOutputSchema) return { acceptedFindingIndexes: [0], summary: "Confirmed." };
          throw new Error("Unexpected schema");
        })
      }))
    } as never);

    const user = await User.create({
      name: "Auto Pipeline",
      email: `auto-${crypto.randomUUID()}@example.com`,
      passwordHash: "hash"
    });
    const project = await Project.create({
      ownerId: user._id,
      name: "Auto Pipeline Project",
      indexingStatus: "empty"
    });
    const zip = buildZipBuffer([
      { name: "src/auth.ts", data: "export const authEnabled = true;\n" }
    ]);

    const res = await startZipImport(String(project._id), String(user._id), zip, {
      runAnalysisInTest: true
    });
    await vi.waitFor(async () => {
      const job = await AnalysisJob.findOne({ jobId: res.jobId }).lean();
      expect(job?.status).toBe("COMPLETED");
    });

    const job = await AnalysisJob.findOne({ jobId: res.jobId }).lean();
    expect(job?.analysisRunId).toBeTruthy();
    expect(job?.reportId).toBeTruthy();
    expect(await EngineeringIssue.countDocuments({ projectId: project._id })).toBeGreaterThanOrEqual(1);
    expect(await EngineeringReport.countDocuments({ projectId: project._id })).toBe(1);

    // Verify interrupted job recovery on startup
    const stuckJob = await AnalysisJob.create({
      jobId: `stuck-${crypto.randomUUID()}`,
      ownerId: String(user._id),
      projectId: String(project._id),
      sourceType: "github",
      status: "ANALYZING",
      currentStage: "Analyzing"
    });
    await recoverInterruptedProjectIndexing();
    const recovered = await AnalysisJob.findOne({ jobId: stuckJob.jobId }).lean();
    expect(recovered?.status).toBe("FAILED");
    expect(recovered?.failure?.code).toBe("JOB_INTERRUPTED");
  });

  it("refuses to mark a job COMPLETED when eligible files remain failed or unindexed, while handling empty files cleanly", async () => {
    vi.mocked(embedChunks).mockImplementation(async (chunks) =>
      chunks.map(() => [0.1, 0.2, 0.3])
    );

    const user = await User.create({
      name: "Integrity Gate",
      email: `gate-${crypto.randomUUID()}@example.com`,
      passwordHash: "hash"
    });
    const project = await Project.create({
      ownerId: user._id,
      name: "Empty + Partial Project",
      indexingStatus: "empty"
    });

    // 1. Empty file (__init__.py) + real file should still verify integrity and mark COMPLETED
    const zipWithEmpty = buildZipBuffer([
      { name: "pkg/__init__.py", data: "" },
      { name: "pkg/app.py", data: "def handler():\n  return 'ok'\n" }
    ]);
    const cleanRes = await startZipImport(String(project._id), String(user._id), zipWithEmpty);
    await vi.waitFor(async () => {
      const job = await AnalysisJob.findOne({ jobId: cleanRes.jobId }).lean();
      expect(job?.status).toBe("COMPLETED");
    });
    const verifiedManifest = await ImportManifest.findOne({ projectId: project._id, generation: 1 }).lean();
    expect(verifiedManifest?.integrityStatus).toBe("verified");
    expect(verifiedManifest?.counts.indexedCount).toBe(2);

    // 2. If a manifest records failed/unprocessed eligible files, job MUST be PARTIALLY_COMPLETED
    await ImportManifest.updateOne(
      { projectId: project._id, generation: 1 },
      {
        $set: {
          integrityStatus: "partial",
          "counts.failedCount": 1,
          importErrors: ["1 eligible file(s) failed during import: pkg/broken.py"]
        }
      }
    );
    const { queueAutoAnalysisJob } = await import("../src/services/project-import.service.js");
    const gatedJobId = await queueAutoAnalysisJob(String(project._id), String(user._id), "github", 1);
    await vi.waitFor(async () => {
      const job = await AnalysisJob.findOne({ jobId: gatedJobId }).lean();
      expect(job?.status).toBe("PARTIALLY_COMPLETED");
    });
    const gatedJob = await AnalysisJob.findOne({ jobId: gatedJobId }).lean();
    expect(gatedJob?.warnings.join(" ")).toContain("1 eligible file(s) failed during import");
  });

  it("reports real service health states on /api/health", async () => {
    vi.mocked(aiProvider.checkHealth).mockResolvedValue({
      provider: "ollama",
      connected: true,
      chatModel: { name: "qwen3:8b", available: true },
      embeddingModel: { name: "nomic-embed-text:latest", available: true, capable: true }
    });
    const res = await request(app).get("/api/health").expect(200);
    expect(res.body).toMatchObject({
      status: "ok",
      mongodb: true,
      services: {
        api: { status: "healthy" },
        mongodb: { status: "healthy" },
        ollama: {
          status: "healthy",
          connected: true,
          chatModelAvailable: true,
          embeddingModelAvailable: true
        },
        vectorSearch: { status: "healthy" }
      }
    });
  });
});
