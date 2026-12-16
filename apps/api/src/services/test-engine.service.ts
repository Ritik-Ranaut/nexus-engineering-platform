import path from "node:path";
import { z } from "zod";
import { ProjectArchitecture } from "../models/project-architecture.model.js";
import { ProjectFile } from "../models/project-file.model.js";
import { VerificationRun } from "../models/verification-run.model.js";
import { redactSecrets } from "../utils/repository-input.js";
import { AppError } from "../utils/app-error.js";
import { generateText } from "./ai.service.js";
import { getOwnedProject } from "./project.service.js";

const generatedTestSchema = z.object({
  testFilePath: z.string().trim().min(3).max(512),
  framework: z.string().trim().min(2).max(64),
  rationale: z.string().trim().min(10).max(1_000),
  testCode: z.string().trim().min(20).max(30_000)
}).strict();

export const getProjectTestingSummary = async (projectId: string, ownerId: string) => {
  const project = await getOwnedProject(projectId, ownerId);
  if (project.activeGeneration < 1) {
    return {
      indexed: false,
      frameworks: [],
      testFiles: [],
      sourceFilesCount: 0,
      coveredSourceCount: 0,
      coverageGaps: [],
      verificationRuns: [],
      executionPolicy: "NEXUS does not execute untrusted repository scripts directly on the host."
    };
  }

  const [files, architecture, verificationRuns] = await Promise.all([
    ProjectFile.find({ ownerId, projectId, generation: project.activeGeneration })
      .select("filePath language category lineCount symbols imports")
      .sort({ filePath: 1 })
      .lean(),
    ProjectArchitecture.findOne({ ownerId, projectId, generation: project.activeGeneration })
      .select("summary")
      .lean(),
    VerificationRun.find({ projectId: project._id, userId: ownerId })
      .sort({ createdAt: -1 })
      .limit(15)
      .lean()
  ]);

  const testFiles = files.filter((f) => f.category === "test");
  const testableSourceFiles = files.filter((f) =>
    f.category !== "test" &&
    f.category !== "configuration" &&
    f.category !== "documentation" &&
    /\.(ts|tsx|js|jsx|py|go|rs|java)$/i.test(f.filePath)
  );

  const testBasenames = new Set(
    testFiles.map((tf) =>
      path.posix.basename(tf.filePath)
        .replace(/\.(test|spec)\.[^.]+$/i, "")
        .replace(/^test_/i, "")
        .replace(/_test\.[^.]+$/i, "")
        .replace(/\.[^.]+$/, "")
        .toLowerCase()
    )
  );
  const testImportTargets = new Set(
    testFiles.flatMap((tf) => tf.imports.map((imp) => path.posix.basename(imp).replace(/\.[^.]+$/, "").toLowerCase()))
  );

  const coverageGaps: Array<{
    filePath: string;
    category: string;
    language: string;
    lineCount: number;
    symbolCount: number;
    priority: "high" | "medium" | "low";
  }> = [];

  let coveredSourceCount = 0;
  for (const src of testableSourceFiles) {
    const base = path.posix.basename(src.filePath).replace(/\.[^.]+$/, "").toLowerCase();
    const isCovered = testBasenames.has(base) || testImportTargets.has(base);
    if (isCovered) {
      coveredSourceCount += 1;
    } else {
      const priority = ["route", "controller", "service", "model"].includes(src.category)
        ? "high"
        : ["page", "component", "hook"].includes(src.category)
          ? "medium"
          : "low";
      coverageGaps.push({
        filePath: src.filePath,
        category: src.category,
        language: src.language,
        lineCount: src.lineCount,
        symbolCount: src.symbols.length,
        priority
      });
    }
  }

  const priorityRank = { high: 0, medium: 1, low: 2 };
  coverageGaps.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority] || b.lineCount - a.lineCount);

  const archSummary = (architecture?.summary ?? {}) as {
    detectedStack?: { frameworks?: string[] };
  };
  const frameworks = (archSummary.detectedStack?.frameworks ?? []).filter((fw) =>
    ["Vitest", "Jest", "Pytest", "Playwright"].includes(fw)
  );

  return {
    indexed: true,
    frameworks,
    testFiles: testFiles.map((tf) => ({
      filePath: tf.filePath,
      language: tf.language,
      lineCount: tf.lineCount
    })),
    sourceFilesCount: testableSourceFiles.length,
    coveredSourceCount,
    coverageGaps: coverageGaps.slice(0, 60),
    verificationRuns,
    executionPolicy: "NEXUS discovers tests and generates test suites for review; untrusted imported code is never executed directly on the API host."
  };
};

export const generateTestsForProjectFile = async (
  projectId: string,
  ownerId: string,
  filePath: string,
  signal?: AbortSignal
) => {
  const project = await getOwnedProject(projectId, ownerId);
  if (project.activeGeneration < 1) {
    throw new AppError(409, "Index this project before generating tests", "PROJECT_NOT_INDEXED");
  }
  const target = await ProjectFile.findOne({
    ownerId,
    projectId,
    generation: project.activeGeneration,
    filePath
  }).lean();
  if (!target) {
    throw new AppError(404, "Target source file not found in active generation", "PROJECT_FILE_NOT_FOUND");
  }

  const ext = path.posix.extname(target.filePath) || ".ts";
  const suggestedPath = target.filePath.replace(new RegExp(`${ext.replace(".", "\\.")}$`), `.test${ext}`);
  const prompt = [
    "Generate a concise, practical unit/integration test suite for the following source file.",
    "Return ONLY JSON: { testFilePath: string, framework: string, rationale: string, testCode: string }.",
    "Do not claim tests were executed or passed. Never include real secrets.",
    `Target file: ${target.filePath} (${target.language}, category: ${target.category})`,
    `Suggested test path: ${suggestedPath}`,
    `Symbols: ${target.symbols.join(", ") || "none"}`,
    `Source:\n${target.content.slice(0, 12_000)}`
  ].join("\n");

  const raw = (await generateText(prompt, signal))
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  let parsed: z.infer<typeof generatedTestSchema>;
  try {
    parsed = generatedTestSchema.parse(JSON.parse(raw));
  } catch {
    throw new AppError(502, "The AI model returned an invalid test suite structure", "INVALID_TEST_GENERATION");
  }

  return {
    targetFile: target.filePath,
    testFilePath: parsed.testFilePath,
    framework: parsed.framework,
    rationale: parsed.rationale,
    testCode: redactSecrets(parsed.testCode),
    executed: false,
    note: "Generated for human review. Tests have not been executed."
  };
};
