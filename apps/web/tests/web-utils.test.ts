import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { githubRepositoryUrlError, normalizeGitHubRepositoryUrlInput } from "../src/utils/github-url.ts";
import { reportToJson, reportToMarkdown } from "../src/utils/report-export.ts";
import type { EngineeringReport } from "../src/api/client.ts";

describe("web GitHub URL helpers", () => {
  it("normalizes SSH, shorthand, and HTTP GitHub URLs", () => {
    assert.equal(normalizeGitHubRepositoryUrlInput("git@github.com:acme/demo.git"), "https://github.com/acme/demo");
    assert.equal(normalizeGitHubRepositoryUrlInput("acme/demo"), "https://github.com/acme/demo");
    assert.equal(normalizeGitHubRepositoryUrlInput("http://github.com/acme/demo"), "https://github.com/acme/demo");
  });

  it("rejects file/blob URLs and non-github hosts", () => {
    assert.ok(githubRepositoryUrlError("https://gitlab.com/acme/demo"));
    assert.ok(githubRepositoryUrlError("https://github.com/acme/demo/blob/main/index.ts"));
    assert.equal(githubRepositoryUrlError("https://github.com/acme/demo"), null);
  });
});

describe("web report export helpers", () => {
  it("exports confirmed and unverified findings to Markdown and JSON", () => {
    const sampleReport: EngineeringReport = {
      reportId: "rep-1",
      projectId: "proj-1",
      userId: "user-1",
      reportType: "project_health",
      title: "Project health report",
      summary: "Confirmed 1 finding.",
      status: "partial",
      findingRefs: [{ findingId: "f-1", runId: "r-1", source: "issue" }],
      unverifiedFindingRefs: [],
      findings: [
        {
          issueId: "f-1",
          runId: "r-1",
          agent: "security",
          category: "security",
          severity: "high",
          title: "Eval usage",
          description: "Dynamic eval call.",
          reasoningSummary: "Matched eval() in src/app.ts.",
          affectedFiles: ["src/app.ts"],
          evidence: [{ filePath: "src/app.ts", startLine: 3, endLine: 3, quote: "eval(x)", explanation: "Unsafe" }],
          recommendation: "Remove eval().",
          confidence: 0.92,
          status: "open",
          verification: "confirmed",
          createdAt: "2026-12-16T00:00:00.000Z"
        }
      ],
      severityCounts: { high: 1 },
      categoryCounts: { security: 1 },
      sections: [{ category: "security", summary: "1 finding", findingIds: ["f-1"] }],
      affectedFiles: [{ filePath: "src/app.ts", findingIds: ["f-1"] }],
      recommendations: [{ findingId: "f-1", title: "Eval usage", action: "Remove eval().", category: "security", severity: "high", affectedFiles: ["src/app.ts"] }],
      limitations: ["Test limitation"],
      healthScore: { status: "insufficient_data", value: null, formula: "f", rationale: "r" },
      generation: { sourceFingerprint: "fp", sourceRunIds: ["r-1"], indexedGeneration: 1, narrativeStatus: "fallback", generatedAt: "2026-12-16T00:00:00.000Z" },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z"
    };

    const md = reportToMarkdown(sampleReport);
    assert.match(md, /# Project health report/);
    assert.match(md, /Eval usage/);
    assert.match(md, /src\/app\.ts:3-3/);
    const parsed = JSON.parse(reportToJson(sampleReport)) as EngineeringReport;
    assert.equal(parsed.reportId, "rep-1");
  });
});
