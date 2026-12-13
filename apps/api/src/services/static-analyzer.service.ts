import { randomUUID } from "node:crypto";
import type { AgentIssue } from "../agents/agent.types.js";
import type { SafeRepositoryFile } from "../utils/repository-input.js";
import type { DetectedProjectStack } from "./project-architecture.service.js";

interface StaticPatternRule {
  id: string;
  agent: AgentIssue["agent"];
  severity: AgentIssue["severity"];
  title: string;
  description: string;
  reasoningSummary: string;
  recommendation: string;
  confidence: number;
  pattern: RegExp;
  fileFilter?: (filePath: string) => boolean;
}

const codeFileFilter = (filePath: string) =>
  /\.(js|jsx|ts|tsx|mjs|cjs|py|rb|php|go|java)$/i.test(filePath) &&
  !/(^|\/)(tests?|__tests__|fixtures?)(\/|$)|\.(test|spec)\.[^.]+$/i.test(filePath);

const staticRules: StaticPatternRule[] = [
  {
    id: "redacted-secret",
    agent: "security",
    severity: "critical",
    title: "Hardcoded secret or credential literal detected in source",
    description: "A credential-like secret literal was detected and redacted during import. Hardcoded credentials in source repositories can leak through version control and build artifacts.",
    reasoningSummary: "Deterministic secret scanning matched a literal credential pattern in this file and replaced the sensitive value with [REDACTED].",
    recommendation: "Move the secret to environment variables or a secret manager, rotate the exposed credential, and verify `.env` files are git-ignored.",
    confidence: 0.96,
    pattern: /\[REDACTED\]/,
    fileFilter: (filePath) => !/\.(md|mdx|txt|example|sample|template)$/i.test(filePath)
  },
  {
    id: "dynamic-eval",
    agent: "security",
    severity: "high",
    title: "Dynamic code execution via eval() or new Function()",
    description: "Evaluating strings as executable code introduces code-injection risk if any part of the input is user-controlled and hinders static verification.",
    reasoningSummary: "Static AST/pattern inspection detected a direct call to `eval(` or `new Function(` in application source.",
    recommendation: "Replace dynamic code evaluation with structured data parsing (such as JSON.parse) or an explicit dispatch map.",
    confidence: 0.92,
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    fileFilter: codeFileFilter
  },
  {
    id: "shell-execution",
    agent: "security",
    severity: "high",
    title: "Shell command execution detected",
    description: "Invoking a shell (`exec`, `execSync`, `os.system`, or `subprocess` with `shell=True`) can expose command injection if any interpolated value originates from untrusted input.",
    reasoningSummary: "Static pattern matching detected a shell-based process execution call in non-test source code.",
    recommendation: "Prefer argument-array execution (`execFile`, `spawn` with `shell: false`, or `subprocess.run(..., shell=False)`) and strictly validate inputs.",
    confidence: 0.88,
    pattern: /\b(?:child_process\.(?:exec|execSync)|os\.system)\s*\(|shell\s*=\s*True/,
    fileFilter: codeFileFilter
  },
  {
    id: "dom-xss-sink",
    agent: "security",
    severity: "high",
    title: "Potential DOM XSS sink (dangerouslySetInnerHTML / innerHTML)",
    description: "Injecting raw HTML strings into the DOM bypasses framework escaping and can execute arbitrary scripts if the HTML contains untrusted content.",
    reasoningSummary: "Static inspection found `dangerouslySetInnerHTML` or direct `.innerHTML` assignment in frontend code.",
    recommendation: "Render structured JSX/text nodes directly, or sanitize untrusted HTML with a strict allowlist sanitizer such as DOMPurify before rendering.",
    confidence: 0.86,
    pattern: /dangerouslySetInnerHTML|\.innerHTML\s*=/,
    fileFilter: codeFileFilter
  },
  {
    id: "tls-bypass",
    agent: "security",
    severity: "critical",
    title: "TLS certificate verification disabled",
    description: "Disabling TLS certificate checks exposes outbound HTTPS traffic to man-in-the-middle interception.",
    reasoningSummary: "Static inspection matched `NODE_TLS_REJECT_UNAUTHORIZED = '0'` or `rejectUnauthorized: false`.",
    recommendation: "Remove the TLS verification bypass and configure trusted CA certificates instead.",
    confidence: 0.95,
    pattern: /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']0["']|rejectUnauthorized\s*:\s*false/,
    fileFilter: codeFileFilter
  },
  {
    id: "unsafe-yaml-load",
    agent: "security",
    severity: "high",
    title: "Unsafe yaml.load() usage without SafeLoader",
    description: "Calling `yaml.load()` without `SafeLoader` in Python can deserialize arbitrary Python objects and lead to remote code execution.",
    reasoningSummary: "Static inspection found `yaml.load(` without an explicit `SafeLoader` argument.",
    recommendation: "Use `yaml.safe_load(...)` or pass `Loader=yaml.SafeLoader` explicitly.",
    confidence: 0.9,
    pattern: /\byaml\.load\s*\((?!.*SafeLoader)/,
    fileFilter: (filePath) => /\.py$/i.test(filePath)
  },
  {
    id: "empty-catch",
    agent: "code_quality",
    severity: "medium",
    title: "Empty catch block silently swallows errors",
    description: "An empty `catch` block discards runtime failures without logging or recovery, making production debugging and fault diagnosis difficult.",
    reasoningSummary: "Static line scanning found a `catch` block with an empty body.",
    recommendation: "Log the failure safely, propagate an error, or document an explicit fallback behavior inside the `catch` block.",
    confidence: 0.82,
    pattern: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/,
    fileFilter: codeFileFilter
  }
];

export const runStaticAnalysis = (
  files: SafeRepositoryFile[],
  stack: DetectedProjectStack,
  runId = `static-${randomUUID()}`
): AgentIssue[] => {
  const issues: AgentIssue[] = [];
  const seenKeys = new Set<string>();
  const now = new Date().toISOString();

  for (const file of files) {
    const lines = file.content.split(/\r?\n/);

    if (file.path.endsWith("package.json")) {
      try {
        JSON.parse(file.content);
      } catch {
        const firstLine = lines[0]?.trim() || "{";
        issues.push({
          issueId: randomUUID(),
          runId,
          agent: "code_quality",
          category: "code_quality",
          severity: "high",
          title: "Invalid JSON in package.json manifest",
          description: "The package manifest could not be parsed as valid JSON, which breaks dependency discovery and package installation.",
          reasoningSummary: "Deterministic JSON parsing of this `package.json` file threw a syntax error.",
          affectedFiles: [file.path],
          evidence: [{
            filePath: file.path,
            startLine: 1,
            endLine: 1,
            quote: firstLine.slice(0, 240),
            explanation: "Manifest failed deterministic JSON.parse validation."
          }],
          recommendation: "Fix the JSON syntax error in this `package.json` file and revalidate dependencies.",
          confidence: 0.99,
          status: "open",
          createdAt: now
        });
      }
    }

    for (const rule of staticRules) {
      if (rule.fileFilter && !rule.fileFilter(file.path)) continue;
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx] ?? "";
        if (!rule.pattern.test(line)) continue;
        const quote = line.trim().slice(0, 240);
        if (!quote) continue;
        const dedupKey = `${rule.id}:${file.path}`;
        if (seenKeys.has(dedupKey)) break;
        seenKeys.add(dedupKey);
        issues.push({
          issueId: randomUUID(),
          runId,
          agent: rule.agent,
          category: rule.agent,
          severity: rule.severity,
          title: rule.title,
          description: rule.description,
          reasoningSummary: rule.reasoningSummary,
          affectedFiles: [file.path],
          evidence: [{
            filePath: file.path,
            startLine: idx + 1,
            endLine: idx + 1,
            quote,
            explanation: `Matched deterministic rule "${rule.id}" on line ${idx + 1}.`
          }],
          recommendation: rule.recommendation,
          confidence: rule.confidence,
          status: "open",
          createdAt: now
        });
        break;
      }
    }
  }

  const codeFiles = files.filter((file) => codeFileFilter(file.path));
  const anchorFile = files.find((file) => /(^|\/)(package\.json|requirements\.txt|go\.mod|pyproject\.toml)$/i.test(file.path)) ?? codeFiles[0];
  if (codeFiles.length >= 5 && anchorFile) {
    const anchorQuote = (anchorFile.content.split(/\r?\n/)[0] ?? "").trim().slice(0, 240);
    if (anchorQuote) {
      if (!stack.hasTests) {
        issues.push({
          issueId: randomUUID(),
          runId,
          agent: "testing",
          category: "testing",
          severity: "medium",
          title: "No automated test files detected in repository",
          description: `Inspected ${files.length} indexed files (${codeFiles.length} application source files) and found no test suite or test files.`,
          reasoningSummary: "Deterministic file-category analysis across all indexed files found zero test files.",
          affectedFiles: [anchorFile.path],
          evidence: [{
            filePath: anchorFile.path,
            startLine: 1,
            endLine: 1,
            quote: anchorQuote,
            explanation: `Repository contains ${codeFiles.length} source files and 0 detected test files.`
          }],
          recommendation: "Add automated unit and integration tests for critical routes, services, and UI workflows.",
          confidence: 0.9,
          status: "open",
          createdAt: now
        });
      }
      if (!stack.hasDocs) {
        issues.push({
          issueId: randomUUID(),
          runId,
          agent: "documentation",
          category: "documentation",
          severity: "low",
          title: "Repository lacks a README or setup documentation file",
          description: "No README or documentation file was discovered among the indexed repository files.",
          reasoningSummary: "Deterministic file discovery found no README, CHANGELOG, or docs files in the project snapshot.",
          affectedFiles: [anchorFile.path],
          evidence: [{
            filePath: anchorFile.path,
            startLine: 1,
            endLine: 1,
            quote: anchorQuote,
            explanation: "No README or documentation files were discovered in the repository."
          }],
          recommendation: "Add a README.md documenting prerequisites, environment variables, local startup commands, and architecture overview.",
          confidence: 0.9,
          status: "open",
          createdAt: now
        });
      }
    }
  }

  return issues;
};
