import path from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";
import { languageForPath } from "./code-chunker.service.js";
import type { SafeRepositoryFile } from "../utils/repository-input.js";

export const architectureCategories = [
  "route",
  "page",
  "controller",
  "service",
  "model",
  "component",
  "hook",
  "utility",
  "configuration",
  "test",
  "other"
] as const;

export type ArchitectureCategory = typeof architectureCategories[number];

export interface ProjectFileAnalysis {
  filePath: string;
  language: string;
  category: ArchitectureCategory;
  lineCount: number;
  sizeBytes: number;
  contentHash: string;
  imports: string[];
  symbols: string[];
}

export interface ArchitectureNode extends ProjectFileAnalysis {
  id: string;
  label: string;
  type: ArchitectureCategory;
}

export interface ArchitectureRelationship {
  id: string;
  source: string;
  target: string;
  type: "IMPORTS";
  evidence: string;
  sourceOfInference: "static_import";
  confidence: 1;
  verificationStatus: "statically_confirmed";
}

const categoryPatterns: [ArchitectureCategory, RegExp[]][] = [
  ["test", [/(^|\/)__tests__(\/|$)/, /(^|\/)tests?(\/|$)/, /\.(test|spec)\.[^.]+$/]],
  ["route", [/(^|\/)routes?(\/|$)/, /\.(route|routes)\.[^.]+$/]],
  ["page", [/(^|\/)pages?(\/|$)/, /\.(page|pages)\.[^.]+$/]],
  ["controller", [/(^|\/)controllers?(\/|$)/, /\.controller\.[^.]+$/]],
  ["service", [/(^|\/)services?(\/|$)/, /\.service\.[^.]+$/]],
  ["model", [/(^|\/)models?(\/|$)/, /\.model\.[^.]+$/]],
  ["component", [/(^|\/)components?(\/|$)/, /\.(component|components)\.[^.]+$/]],
  ["hook", [/(^|\/)hooks?(\/|$)/, /(^|\/)use[A-Z][^/]*\.[^.]+$/]],
  ["utility", [/(^|\/)utils?(\/|$)/, /(^|\/)lib(\/|$)/]],
  ["configuration", [
    /(^|\/)config(uration)?(\/|$)/,
    /(^|\/)(vite|vitest|webpack|jest|eslint|prettier|tailwind|postcss|next|babel|rollup)\.config\./,
    /(^|\/)\.?eslintrc(\.[^/]+)?$/,
    /(^|\/)\.?prettierrc(\.[^/]+)?$/,
    /(^|\/)(package|settings)\.[^/]+$/,
    /(^|\/)tsconfig(\.[^/]+)?\.json$/,
    /(^|\/)(dockerfile|makefile|docker-compose(\.[^/]+)?\.ya?ml)$/
  ]]
];

const classifyFile = (filePath: string): ArchitectureCategory => {
  const normalized = filePath.toLowerCase();
  return categoryPatterns.find(([, patterns]) =>
    patterns.some((pattern) => pattern.test(normalized))
  )?.[0] ?? "other";
};

const extractImports = (source: string, filePath: string): string[] => {
  const imports = new Set<string>();
  const extension = path.posix.extname(filePath).toLowerCase();
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(extension)) {
    const scriptKind = extension === ".tsx" ? ts.ScriptKind.TSX
      : extension === ".jsx" ? ts.ScriptKind.JSX
        : [".js", ".mjs", ".cjs"].includes(extension) ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
    const addModuleSpecifier = (node: ts.Expression | undefined) => {
      if (node && ts.isStringLiteralLike(node)) imports.add(node.text);
    };
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        addModuleSpecifier(node.moduleSpecifier);
      } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
        const [argument] = node.arguments;
        if (
          node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require")
        ) addModuleSpecifier(argument);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return [...imports].sort();
  }
  const patterns = [
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/gm
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const imported = match[1] ?? match[2];
      if (imported) imports.add(imported);
    }
  }
  return [...imports].sort();
};

const extractSymbols = (source: string): string[] => {
  const symbols = new Set<string>();
  const patterns = [
    /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g,
    /^\s*def\s+([A-Za-z_]\w*)\s*\(/gm
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) symbols.add(match[1]);
    }
  }
  return [...symbols].sort();
};

export interface DetectedApiEndpoint {
  method: string;
  path: string;
  filePath: string;
  line: number;
}

export interface DetectedApiCall {
  path: string;
  filePath: string;
  line: number;
}

export interface DetectedDatabaseModel {
  name: string;
  kind: string;
  filePath: string;
  line: number;
}

export interface DetectedEntryPoint {
  filePath: string;
  kind: "api_server" | "web_client" | "cli_or_worker" | "python_app" | "go_main";
}

export interface DetectedApiMapping {
  method: string;
  path: string;
  clientFile: string;
  clientLine: number;
  serverFile: string;
  serverLine: number;
}

export interface DetectedDatabaseMapping {
  modelName: string;
  kind: string;
  modelFile: string;
  consumerFiles: string[];
}

export interface DetectedAiIntegration {
  filePath: string;
  providers: string[];
}

export interface DetectedProjectStack {
  languages: string[];
  frameworks: string[];
  services: string[];
  workspaces: string[];
  hasTests: boolean;
  hasDocs: boolean;
  apiEndpoints: DetectedApiEndpoint[];
  apiCalls: DetectedApiCall[];
  databaseModels: DetectedDatabaseModel[];
  entryPoints: DetectedEntryPoint[];
  aiIntegrations: DetectedAiIntegration[];
}

const frameworkDetectors: Array<[string, RegExp]> = [
  ["React", /"react"|from\s+["']react["']/],
  ["Next.js", /"next"|next\.config\./],
  ["Vite", /"vite"|vite\.config\./],
  ["Express", /"express"|from\s+["']express["']/],
  ["Fastify", /"fastify"/],
  ["NestJS", /"@nestjs\/core"/],
  ["MongoDB / Mongoose", /"mongoose"|"mongodb"|pymongo|motor/],
  ["Prisma", /"prisma"|"@prisma\/client"|\.prisma$/],
  ["PostgreSQL", /"pg"|"postgres"|psycopg|sqlalchemy/],
  ["Socket.IO", /"socket\.io"|socket\.io-client/],
  ["LangChain", /"@langchain\/|langchain/],
  ["LangGraph", /"@langchain\/langgraph"|langgraph/],
  ["Ollama", /"@langchain\/ollama"|ollama/],
  ["Tailwind CSS", /"tailwindcss"|tailwind\.config\./],
  ["FastAPI", /\bfastapi\b/i],
  ["Flask", /\bflask\b/i],
  ["Django", /\bdjango\b/i],
  ["Spring Boot", /spring-boot/i],
  ["Docker", /(^|\/)dockerfile$/i],
  ["Vitest", /"vitest"|vitest\.config\./],
  ["Jest", /"jest"|jest\.config\./],
  ["Pytest", /\bpytest\b/i]
];

const detectProjectStack = (
  files: SafeRepositoryFile[],
  analyzed: ProjectFileAnalysis[]
): DetectedProjectStack => {
  const languages = [...new Set(analyzed.map((file) => file.language).filter((lang) => lang !== "text"))].sort();
  const frameworks = new Set<string>();
  const workspaces = new Set<string>();
  const services = new Set<string>();
  const apiEndpoints: DetectedApiEndpoint[] = [];
  const apiCalls: DetectedApiCall[] = [];
  const databaseModels: DetectedDatabaseModel[] = [];
  const entryPoints: DetectedEntryPoint[] = [];
  const aiIntegrations: DetectedAiIntegration[] = [];

  for (const file of files) {
    const lowerPath = file.path.toLowerCase();
    const baseName = path.posix.basename(lowerPath);
    if (/^(?:server|app|index)\.(?:ts|js|mjs|cjs)$/.test(baseName) && !/(^|\/)(tests?|__tests__|components|pages)(\/|$)/.test(lowerPath)) {
      entryPoints.push({ filePath: file.path, kind: "api_server" });
    } else if (/^(?:main|index)\.(?:tsx|jsx)$/.test(baseName) || (baseName === "main.ts" && /ReactDOM|createRoot|createApp/i.test(file.content))) {
      entryPoints.push({ filePath: file.path, kind: "web_client" });
    } else if (/^(?:main|app|wsgi|asgi|manage)\.py$/.test(baseName)) {
      entryPoints.push({ filePath: file.path, kind: "python_app" });
    } else if (baseName === "main.go") {
      entryPoints.push({ filePath: file.path, kind: "go_main" });
    } else if (/^(?:worker|cli|bin)\.(?:ts|js|py|go)$/.test(baseName)) {
      entryPoints.push({ filePath: file.path, kind: "cli_or_worker" });
    }

    const aiProviders = new Set<string>();
    if (/@langchain\/langgraph|\blanggraph\b/.test(file.content)) aiProviders.add("LangGraph");
    if (/@langchain\/ollama|\bollama\b|ChatOllama|OllamaEmbeddings/.test(file.content)) aiProviders.add("Ollama");
    if (/@langchain\/core|@langchain\/openai|\blangchain\b/.test(file.content)) aiProviders.add("LangChain");
    if (/@google\/genai|@google\/generative-ai|google\.generativeai|\bGemini\b/.test(file.content)) aiProviders.add("Gemini");
    if (/\bopenai\b|@ai-sdk\/openai/.test(file.content)) aiProviders.add("OpenAI");
    if (aiProviders.size > 0 && !/(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\.[^.]+$/i.test(lowerPath)) {
      aiIntegrations.push({ filePath: file.path, providers: [...aiProviders].sort() });
    }
    const parts = file.path.split("/");
    if (parts.length >= 2 && ["apps", "packages", "services"].includes(parts[0]!.toLowerCase())) {
      workspaces.add(`${parts[0]}/${parts[1]}`);
    }
    if (/(^|\/)(frontend|client|web|ui)(\/|$)/i.test(lowerPath)) services.add("frontend");
    if (/(^|\/)(backend|server|api)(\/|$)/i.test(lowerPath)) services.add("backend");
    if (/(^|\/)(ai|ml|agents?|llm|rag)(\/|$)/i.test(lowerPath)) services.add("ai_service");
    if (/(^|\/)(models?|prisma|migrations?|db|database)(\/|$)/i.test(lowerPath)) services.add("database");
    if (/(^|\/)(docker|k8s|terraform|infra|\.github)(\/|$)|dockerfile|docker-compose/i.test(lowerPath)) {
      services.add("infrastructure");
    }

    for (const [label, pattern] of frameworkDetectors) {
      if (pattern.test(file.path) || (file.path.endsWith("package.json") || file.path.endsWith("requirements.txt") || file.path.endsWith("pyproject.toml") || file.path.endsWith("pom.xml")) && pattern.test(file.content)) {
        frameworks.add(label);
      }
    }
    if (/from\s+["']react["']|from\s+["']express["']|@langchain\/langgraph|@langchain\/ollama/.test(file.content)) {
      for (const [label, pattern] of frameworkDetectors) {
        if (pattern.test(file.content)) frameworks.add(label);
      }
    }

    const lines = file.content.split(/\r?\n/);
    lines.forEach((line, index) => {
      const lineNum = index + 1;
      const expressMatch = line.match(/\b(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']/i);
      if (expressMatch?.[1] && expressMatch[2] && apiEndpoints.length < 150) {
        apiEndpoints.push({
          method: expressMatch[1].toUpperCase(),
          path: expressMatch[2],
          filePath: file.path,
          line: lineNum
        });
      }
      const pyRouteMatch = line.match(/@(?:app|router|bp)\.(get|post|put|patch|delete|route)\s*\(\s*["']([^"']+)["']/i);
      if (pyRouteMatch?.[1] && pyRouteMatch[2] && apiEndpoints.length < 150) {
        apiEndpoints.push({
          method: pyRouteMatch[1].toUpperCase(),
          path: pyRouteMatch[2],
          filePath: file.path,
          line: lineNum
        });
      }
      const fetchMatch = line.match(/\b(?:fetch|axios\.(?:get|post|put|patch|delete))\s*\(\s*[`"'](\/api\/[^`"'\s$]+|`[^`]+`)/);
      if (fetchMatch?.[1] && apiCalls.length < 150) {
        apiCalls.push({
          path: fetchMatch[1].replace(/^`|`$/g, ""),
          filePath: file.path,
          line: lineNum
        });
      }
      const mongooseMatch = line.match(/\bmodel\s*\(\s*["']([A-Za-z0-9_]+)["']/);
      if (mongooseMatch?.[1] && databaseModels.length < 100) {
        databaseModels.push({ name: mongooseMatch[1], kind: "mongoose", filePath: file.path, line: lineNum });
      }
      const prismaMatch = file.path.endsWith(".prisma") ? line.match(/^\s*model\s+([A-Za-z0-9_]+)\s*\{/) : null;
      if (prismaMatch?.[1] && databaseModels.length < 100) {
        databaseModels.push({ name: prismaMatch[1], kind: "prisma", filePath: file.path, line: lineNum });
      }
      const sqlMatch = line.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z0-9_]+)[`"']?/i);
      if (sqlMatch?.[1] && databaseModels.length < 100) {
        databaseModels.push({ name: sqlMatch[1], kind: "sql", filePath: file.path, line: lineNum });
      }
    });
  }

  const hasTests = analyzed.some((file) => file.category === "test");
  const hasDocs = files.some((file) => /(^|\/)(readme|contributing|changelog|docs)(\.|\/|$)/i.test(file.path));

  return {
    languages,
    frameworks: [...frameworks].sort(),
    services: [...services].sort(),
    workspaces: [...workspaces].sort(),
    hasTests,
    hasDocs,
    apiEndpoints,
    apiCalls,
    databaseModels,
    entryPoints,
    aiIntegrations
  };
};

const normalizeApiPathForMatch = (rawPath: string) =>
  rawPath
    .split("?")[0]!
    .replace(/\$\{[^}]+\}/g, ":param")
    .replace(/:[^/]+/g, ":param")
    .replace(/\/+$/, "");

const buildDomainMappings = (
  analyzed: ProjectFileAnalysis[],
  relationships: ArchitectureRelationship[],
  stack: DetectedProjectStack
) => {
  const apiMappings: DetectedApiMapping[] = [];
  for (const call of stack.apiCalls) {
    const normalizedCall = normalizeApiPathForMatch(call.path);
    const matchedEndpoint = stack.apiEndpoints.find((endpoint) => {
      const normalizedEp = normalizeApiPathForMatch(endpoint.path);
      return normalizedCall === normalizedEp ||
        normalizedCall.endsWith(normalizedEp) ||
        (normalizedEp !== "/" && normalizedCall.includes(normalizedEp));
    });
    if (matchedEndpoint) {
      apiMappings.push({
        method: matchedEndpoint.method,
        path: matchedEndpoint.path,
        clientFile: call.filePath,
        clientLine: call.line,
        serverFile: matchedEndpoint.filePath,
        serverLine: matchedEndpoint.line
      });
    }
  }

  const databaseMappings: DetectedDatabaseMapping[] = stack.databaseModels.map((model) => ({
    modelName: model.name,
    kind: model.kind,
    modelFile: model.filePath,
    consumerFiles: relationships
      .filter((rel) => rel.target === model.filePath)
      .map((rel) => rel.source)
      .sort()
  }));

  const connectedNodes = new Set<string>();
  for (const rel of relationships) {
    connectedNodes.add(rel.source);
    connectedNodes.add(rel.target);
  }
  const entrySet = new Set(stack.entryPoints.map((ep) => ep.filePath));
  const disconnectedNodes = analyzed
    .filter((node) =>
      !connectedNodes.has(node.filePath) &&
      !entrySet.has(node.filePath) &&
      node.category !== "test" &&
      node.category !== "configuration" &&
      /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|vue|svelte)$/i.test(node.filePath)
    )
    .map((node) => node.filePath)
    .slice(0, 100);

  return { apiMappings, databaseMappings, disconnectedNodes };
};

export const analyzeProjectFiles = (files: SafeRepositoryFile[]) => {
  const analyzed = files.map((file): ProjectFileAnalysis => ({
    filePath: file.path,
    language: languageForPath(file.path),
    category: classifyFile(file.path),
    lineCount: file.content.length === 0 ? 0 : file.content.split(/\r\n|\r|\n/).length,
    sizeBytes: Buffer.byteLength(file.content, "utf8"),
    contentHash: createHash("sha256").update(file.content).digest("hex"),
    imports: extractImports(file.content, file.path),
    symbols: extractSymbols(file.content)
  }));
  const byPath = new Map(analyzed.map((file) => [file.filePath, file]));
  const nodes: ArchitectureNode[] = analyzed.map((file) => ({
    ...file,
    id: file.filePath,
    label: path.posix.basename(file.filePath),
    type: file.category
  }));
  const relationships: ArchitectureRelationship[] = [];

  for (const file of files) {
    for (const specifier of extractImports(file.content, file.path)) {
      if (!specifier.startsWith(".")) continue;
      let relativeSpecifier = specifier;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        const leadingDots = specifier.match(/^\.+/)?.[0].length ?? 0;
        const remainder = specifier.slice(leadingDots).replace(/\./g, "/");
        const prefix = leadingDots <= 1 ? "./" : "../".repeat(leadingDots - 1);
        relativeSpecifier = `${prefix}${remainder}`;
      }
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), relativeSpecifier));
      const sourceExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".vue"];
      const knownExtension = path.posix.extname(base);
      const extensionlessBase = knownExtension ? base.slice(0, -knownExtension.length) : base;
      const candidates = [
        base,
        ...sourceExtensions.map((extension) => `${extensionlessBase}${extension}`),
        ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"].map((extension) => `${base}/index${extension}`),
        `${base}/__init__.py`
      ];
      const target = candidates.find((candidate) => byPath.has(candidate));
      if (target) {
        const id = createHash("sha256")
          .update(`${file.path}:IMPORTS:${target}:${specifier}`)
          .digest("hex");
        relationships.push({
          id,
          source: file.path,
          target,
          type: "IMPORTS",
          evidence: specifier,
          sourceOfInference: "static_import",
          confidence: 1,
          verificationStatus: "statically_confirmed"
        });
      }
    }
  }

  const stack = detectProjectStack(files, analyzed);
  const { apiMappings, databaseMappings, disconnectedNodes } = buildDomainMappings(
    analyzed,
    relationships,
    stack
  );
  const categorySummary = Object.fromEntries(architectureCategories.map((category) => [
    category,
    analyzed.filter((file) => file.category === category).length
  ]));
  const summary = {
    ...categorySummary,
    detectedStack: {
      languages: stack.languages,
      frameworks: stack.frameworks,
      services: stack.services,
      workspaces: stack.workspaces,
      hasTests: stack.hasTests,
      hasDocs: stack.hasDocs
    },
    apiEndpoints: stack.apiEndpoints,
    apiCalls: stack.apiCalls,
    databaseModels: stack.databaseModels,
    entryPoints: stack.entryPoints,
    aiIntegrations: stack.aiIntegrations,
    apiMappings,
    databaseMappings,
    disconnectedNodes
  };
  return { files: analyzed, nodes, relationships, summary, stack };
};
