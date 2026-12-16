import type { SpecialistAgentId } from "./agent.types.js";

export interface AgentDefinition {
  id: SpecialistAgentId;
  name: string;
  responsibility: string;
  allowedTools: readonly AgentToolName[];
  focus: string;
}

export const agentToolNames = [
  "searchCode",
  "readFile",
  "findReferences",
  "inspectProject",
  "retrieveContext",
  "searchMemory"
] as const;
export type AgentToolName = typeof agentToolNames[number];

export const agentDefinitions: Record<SpecialistAgentId, AgentDefinition> = {
  code_quality: {
    id: "code_quality",
    name: "Code Quality Agent",
    responsibility: "Find concrete correctness bugs, maintainability problems, and meaningful duplication.",
    allowedTools: ["searchCode", "readFile", "findReferences", "inspectProject", "retrieveContext"],
    focus: "Report only actionable defects or clear maintainability risks supported by source evidence."
  },
  security: {
    id: "security",
    name: "Security Agent",
    responsibility: "Investigate authentication, authorization, injection, secrets, and unsafe patterns.",
    allowedTools: ["searchCode", "readFile", "findReferences", "inspectProject", "retrieveContext", "searchMemory"],
    focus: "Prioritize exploitable security weaknesses. Do not claim a vulnerability without concrete evidence."
  },
  performance: {
    id: "performance",
    name: "Performance Agent",
    responsibility: "Identify evidenced algorithmic, database, network, or resource bottlenecks.",
    allowedTools: ["searchCode", "readFile", "inspectProject", "retrieveContext"],
    focus: "Report specific measurable or structurally evident inefficiencies; avoid generic optimization advice."
  },
  testing: {
    id: "testing",
    name: "Testing Agent",
    responsibility: "Assess test coverage, test reliability, and missing high-value behavior tests.",
    allowedTools: ["searchCode", "readFile", "inspectProject", "retrieveContext", "searchMemory"],
    focus: "Use observed test files and source behavior. Do not claim tests were run or coverage measured."
  },
  documentation: {
    id: "documentation",
    name: "Documentation Agent",
    responsibility: "Assess setup, API, architecture, and user-facing documentation against project structure.",
    allowedTools: ["searchCode", "readFile", "inspectProject", "retrieveContext", "searchMemory"],
    focus: "Report actionable documentation gaps grounded in observed files, not assumptions about intended behavior."
  }
};

export const maxSpecialistIterations = 5;

export interface DomainLensDefinition {
  id: "frontend" | "backend" | "database" | "ai_engineering" | "devops" | "debugging";
  name: string;
  mappedSpecialists: readonly SpecialistAgentId[];
  focus: string;
}

export const domainLensDefinitions: readonly DomainLensDefinition[] = [
  {
    id: "frontend",
    name: "Frontend Engineering Lens",
    mappedSpecialists: ["code_quality", "performance", "testing"],
    focus: "Inspect React/UI components, hooks, state management, API client calls, accessibility, and render performance."
  },
  {
    id: "backend",
    name: "Backend Engineering Lens",
    mappedSpecialists: ["security", "code_quality", "performance"],
    focus: "Inspect Express/API routes, controllers, middleware, input validation, auth/authz boundaries, and error handling."
  },
  {
    id: "database",
    name: "Database Intelligence Lens",
    mappedSpecialists: ["performance", "security", "code_quality"],
    focus: "Inspect Mongoose/Prisma/SQL schemas, indexes, N+1 queries, tenant isolation filters, and connection handling."
  },
  {
    id: "ai_engineering",
    name: "AI Engineering Lens",
    mappedSpecialists: ["security", "code_quality", "performance"],
    focus: "Inspect LangChain/LangGraph flows, Ollama/LLM timeouts, embedding dimensions, vector retrieval scope, and prompt injection defenses."
  },
  {
    id: "devops",
    name: "DevOps & Config Lens",
    mappedSpecialists: ["security", "documentation", "code_quality"],
    focus: "Inspect Dockerfiles, CI workflows, environment validation, CORS/TLS configuration, and startup scripts."
  },
  {
    id: "debugging",
    name: "Debugging & Reliability Lens",
    mappedSpecialists: ["code_quality", "testing"],
    focus: "Inspect unhandled promise rejections, race conditions, null/undefined dereferences, retry/abort paths, and error propagation."
  }
];
