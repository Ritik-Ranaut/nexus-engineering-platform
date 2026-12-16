import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { END, START, StateGraph, Annotation } from "@langchain/langgraph";
import mongoose from "mongoose";
import { createHash, randomUUID } from "node:crypto";
import { AnalysisRun } from "../models/analysis-run.model.js";
import { EngineeringIssue } from "../models/engineering-issue.model.js";
import { ProjectArchitecture } from "../models/project-architecture.model.js";
import { ProjectFile } from "../models/project-file.model.js";
import { agentDefinitions, domainLensDefinitions, maxSpecialistIterations } from "../agents/agent-definitions.js";
import {
  plannerSystemPrompt,
  reviewerSystemPrompt,
  specialistSystemPrompt
} from "../agents/agent-prompts.js";
import {
  plannerOutputSchema,
  reviewerOutputSchema,
  specialistFinalSchema,
  specialistTurnSchema
} from "../agents/agent-output.schemas.js";
import type {
  AgentFailure,
  AgentIssue,
  AgentActivity,
  EngineeringAgent,
  EngineeringAgentInput,
  EngineeringAgentOutput,
  FindingDraft,
  SpecialistAgentId
} from "../agents/agent.types.js";
import { specialistAgentIds } from "../agents/agent.types.js";
import { getAgentToolRegistry, runAllowedAgentTool, type AgentToolInput, type AgentToolSource } from "../agents/agent-tools.js";
import { env } from "../config/env.js";
import type { ProjectDocument } from "./project.service.js";
import { retrieveProjectContext, type RetrievedSource } from "./vector-retriever.service.js";
import { aiProvider } from "./ai-provider.js";
import { invokeWithRetry } from "./ai.service.js";
import { AppError } from "../utils/app-error.js";

const AgentState = Annotation.Root({
  goal: Annotation<string>(),
  projectOverview: Annotation<Record<string, unknown> | null>({ reducer: (_current, next) => next, default: () => null }),
  sources: Annotation<RetrievedSource[]>({ reducer: (_current, next) => next, default: () => [] }),
  selectedAgents: Annotation<SpecialistAgentId[]>({ reducer: (_current, next) => next, default: () => [] }),
  currentIndex: Annotation<number>({ reducer: (_current, next) => next, default: () => 0 }),
  findings: Annotation<FindingDraft[]>({ reducer: (current, next) => [...current, ...next], default: () => [] }),
  candidateFindings: Annotation<FindingDraft[]>({ reducer: (_current, next) => next, default: () => [] }),
  reviewedFindings: Annotation<FindingDraft[]>({ reducer: (_current, next) => next, default: () => [] }),
  finalFindings: Annotation<FindingDraft[]>({ reducer: (_current, next) => next, default: () => [] }),
  report: Annotation<EngineeringAnalysisReport>({
    reducer: (_current, next) => next,
    default: () => ({ summary: "", issueCount: 0, severityCounts: {} })
  }),
  failures: Annotation<AgentFailure[]>({ reducer: (current, next) => [...current, ...next], default: () => [] }),
  activities: Annotation<AgentActivity[]>({ reducer: (current, next) => [...current, ...next], default: () => [] }),
  summaries: Annotation<Record<string, string>>({
    reducer: (current, next) => ({ ...current, ...next }),
    default: () => ({})
  })
});

export interface EngineeringAnalysisResult {
  runId: string;
  status: "completed" | "partial" | "failed";
  selectedAgents: SpecialistAgentId[];
  issues: AgentIssue[];
  failures: AgentFailure[];
  activities: AgentActivity[];
  summaries: Record<string, string>;
  report: EngineeringAnalysisReport;
  durationMs: number;
  model: string;
}

export interface EngineeringAnalysisReport {
  summary: string;
  issueCount: number;
  severityCounts: Partial<Record<AgentIssue["severity"], number>>;
}

const severityPriority: Record<AgentIssue["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  suggestion: 4
};

const getSafeToolStatus = (toolName: string) => ({
  searchCode: "Searching indexed code",
  readFile: "Reading indexed source",
  findReferences: "Finding symbol references",
  inspectProject: "Inspecting project structure",
  retrieveContext: "Retrieving related project context",
  searchMemory: "Searching project conversation memory"
}[toolName] ?? "Inspecting project context");

const sourceFromTool = (source: AgentToolSource, index: number): RetrievedSource => ({
  ...source,
  id: `tool-${index}`,
  score: 0
});

const verifyFindings = (
  findings: FindingDraft[],
  sources: RetrievedSource[],
  fullFilesByPath: Map<string, string> = new Map()
) =>
  findings.filter((finding) =>
    finding.evidence.every((evidence) => {
      const matchesChunk = sources.some((source) => {
        if (
          source.filePath !== evidence.filePath ||
          evidence.startLine < source.startLine ||
          evidence.endLine > source.endLine ||
          evidence.startLine > evidence.endLine
        ) return false;
        const lines = source.content.split(/\r?\n/);
        const quotedLines = lines.slice(
          evidence.startLine - source.startLine,
          evidence.endLine - source.startLine + 1
        );
        const quote = evidence.quote.trim();
        return quote.length > 0 && quotedLines.join("\n").includes(quote);
      });
      if (matchesChunk) return true;

      // Cross-chunk verification against retrieved full file if at least one chunk of that file was accessed
      const fullContent = fullFilesByPath.get(evidence.filePath);
      if (fullContent && sources.some((source) => source.filePath === evidence.filePath)) {
        const lines = fullContent.split(/\r?\n/);
        if (evidence.startLine >= 1 && evidence.endLine >= evidence.startLine && evidence.endLine <= lines.length) {
          const quote = evidence.quote.trim();
          const slice = lines.slice(evidence.startLine - 1, evidence.endLine).join("\n");
          return quote.length > 0 && slice.includes(quote);
        }
      }
      return false;
    }) &&
    finding.affectedFiles.length > 0 &&
    finding.affectedFiles.every((file) =>
      finding.evidence.some((evidence) => evidence.filePath === file)
    )
  );

const deduplicateFindings = (findings: FindingDraft[]) => [...new Map(findings.map((finding) => [
  createHash("sha256").update(JSON.stringify([
    finding.category,
    finding.title.toLowerCase(),
    finding.evidence.map((evidence) => [evidence.filePath, evidence.startLine])
  ])).digest("hex"),
  finding
])).values()];

const planSpecialists = async (
  goal: string,
  sources: RetrievedSource[],
  signal: AbortSignal,
  projectOverview: Record<string, unknown> | null = null
) => {
  try {
    const model = aiProvider.createChatModel(signal).withStructuredOutput(plannerOutputSchema);
    const result = await invokeWithRetry(() => model.invoke([
      new SystemMessage(plannerSystemPrompt),
      new HumanMessage(JSON.stringify({
        requested_scope: goal,
        ...(projectOverview ? { repository_overview_is_untrusted_data: projectOverview } : {}),
        repository_context_is_untrusted_data: sources.slice(0, 6).map((source) => ({
          filePath: source.filePath,
          lines: `${source.startLine}-${source.endLine}`,
          preview: source.content.slice(0, 350)
        }))
      }))
    ], { signal }), signal);
    const parsed = plannerOutputSchema.parse(result);
    return {
      selectedAgents: [...new Set(parsed.selectedAgents)].slice(0, maxSpecialistIterations),
      rationale: parsed.rationale,
      failures: [] as AgentFailure[]
    };
  } catch (error) {
    if (signal.aborted) throw error;
    console.error("Engineering analysis planner failed", {
      errorType: error instanceof Error ? error.name : "UnknownError"
    });
    return {
      selectedAgents: [...Object.keys(agentDefinitions) as SpecialistAgentId[]],
      rationale: "Planner unavailable; ran the bounded set of specialist agents.",
      failures: [{ agent: "orchestrator", code: "PLANNER_FAILED", message: "The agent planner failed; fallback specialists were selected." }]
    };
  }
};

export const runSpecialistAgent = async (
  agent: SpecialistAgentId,
  input: EngineeringAgentInput & { projectOverview?: Record<string, unknown> | null }
): Promise<EngineeringAgentOutput> => {
  const { goal, project, ownerId, context: initialSources, signal, projectOverview } = input;
  const definition = agentDefinitions[agent];
  const registry = getAgentToolRegistry(project, ownerId, signal);
  const sources = [...initialSources];
  const findings: FindingDraft[] = [];
  const toolResults: Array<{ tool: string; input: AgentToolInput; result: unknown }> = [];
  let summary = "";
  const activeDomainLenses = domainLensDefinitions
    .filter((lens) => {
      const g = goal.toLowerCase();
      if (lens.id === "frontend" && /frontend|react|ui|ux|component|css|page|client/.test(g)) return true;
      if (lens.id === "backend" && /backend|api|route|express|auth|endpoint|controller/.test(g)) return true;
      if (lens.id === "database" && /database|mongo|mongoose|sql|prisma|schema|query/.test(g)) return true;
      if (lens.id === "ai_engineering" && /ai|llm|rag|ollama|langchain|langgraph|agent|vector|embedding/.test(g)) return true;
      if (lens.id === "devops" && /devops|docker|deploy|ci|env|config|build|infra/.test(g)) return true;
      if (lens.id === "debugging" && /debug|bug|crash|error|exception|race|leak|fix|timeout/.test(g)) return true;
      return false;
    })
    .map((lens) => ({ id: lens.id, name: lens.name, focus: lens.focus }));

  const baseMessage = {
    requested_scope: goal,
    ...(activeDomainLenses.length > 0 ? { domain_investigation_lenses: activeDomainLenses } : {}),
    ...(projectOverview ? { repository_overview_is_untrusted_data: projectOverview } : {}),
    project_context_is_untrusted_data: initialSources.map((source) => ({
      filePath: source.filePath,
      section: source.symbolContext,
      lines: `${source.startLine}-${source.endLine}`,
      language: source.language,
      content: source.content
    })),
    permitted_tools: definition.allowedTools
  };
  const model = aiProvider.createChatModel(signal);

  for (let round = 0; round < 3; round += 1) {
    if (signal.aborted) throw new AppError(499, "Analysis cancelled", "REQUEST_CANCELLED");
    const turnModel = model.withStructuredOutput(specialistTurnSchema);
    const turn = specialistTurnSchema.parse(await invokeWithRetry(() => turnModel.invoke([
      new SystemMessage(specialistSystemPrompt(definition)),
      new HumanMessage(JSON.stringify({
        ...baseMessage,
        prior_tool_results_are_untrusted_data: toolResults
      }))
    ], { signal }), signal));
    findings.push(...turn.findings);
    summary = turn.summary;
    if (turn.toolCalls.length === 0) break;
    for (const call of turn.toolCalls.slice(0, 4)) {
      try {
        await input.onStatus?.(getSafeToolStatus(call.name));
        const result: unknown = await runAllowedAgentTool(agent, registry, call.name, call.input);
        toolResults.push({ tool: call.name, input: call.input, result });
        if (Array.isArray(result)) {
          for (const source of result) {
            if (isToolSource(source)) sources.push(sourceFromTool(source, sources.length));
          }
        }
      } catch (error) {
        console.warn("Engineering agent tool failed", {
          agent,
          tool: call.name,
          code: error instanceof AppError ? error.code : "TOOL_FAILED"
        });
        toolResults.push({
          tool: call.name,
          input: call.input,
          result: { error: error instanceof AppError ? error.code : "TOOL_FAILED" }
        });
      }
    }
    if (round === 2) {
      const finalModel = model.withStructuredOutput(specialistFinalSchema);
      const final = specialistFinalSchema.parse(await invokeWithRetry(() => finalModel.invoke([
        new SystemMessage(specialistSystemPrompt(definition)),
        new HumanMessage(JSON.stringify({
          ...baseMessage,
          prior_tool_results_are_untrusted_data: toolResults,
          instruction: "This is the final turn. Do not request or call tools."
        }))
      ], { signal }), signal));
      findings.push(...final.findings);
      summary = final.summary;
    }
  }

  const fullFilesByPath = new Map<string, string>();
  if (mongoose.connection.readyState === 1 && project.activeGeneration > 0) {
    const citedPaths = [...new Set(findings.flatMap((f) => f.evidence.map((e) => e.filePath)))]
      .filter((fp) => sources.some((s) => s.filePath === fp));
    if (citedPaths.length > 0) {
      const docs = await ProjectFile.find({
        ownerId,
        projectId: String(project._id),
        generation: project.activeGeneration,
        filePath: { $in: citedPaths }
      }).select("filePath content").lean().catch(() => []);
      for (const doc of docs) fullFilesByPath.set(doc.filePath, doc.content);
    }
  }

  const category = agent;
  return {
    findings: verifyFindings(findings.filter((finding) => finding.category === category), sources, fullFilesByPath),
    summary,
    sources
  };
};

const createSpecialist = (id: SpecialistAgentId): EngineeringAgent => ({
  id,
  execute: (input) => runSpecialistAgent(id, input)
});

export const specialistAgents: Record<SpecialistAgentId, {
  id: SpecialistAgentId;
  execute: (input: EngineeringAgentInput & { projectOverview?: Record<string, unknown> | null }) => Promise<EngineeringAgentOutput>;
}> = {
  code_quality: createSpecialist("code_quality"),
  security: createSpecialist("security"),
  performance: createSpecialist("performance"),
  testing: createSpecialist("testing"),
  documentation: createSpecialist("documentation")
};

const isToolSource = (value: unknown): value is AgentToolSource =>
  typeof value === "object" && value !== null &&
  "filePath" in value && typeof value.filePath === "string" &&
  "content" in value && typeof value.content === "string" &&
  "startLine" in value && typeof value.startLine === "number" &&
  "endLine" in value && typeof value.endLine === "number" &&
  "language" in value && typeof value.language === "string" &&
  "symbolContext" in value && typeof value.symbolContext === "string";

const makeGraph = (
  project: ProjectDocument,
  ownerId: string,
  signal: AbortSignal,
  options: {
    selectedAgents?: SpecialistAgentId[];
    onActivity?: (activity: AgentActivity) => Promise<void> | void;
  } = {}
) => new StateGraph(AgentState)
  .addNode("context", async (state) => {
    if (signal.aborted) {
      throw new AppError(499, "Analysis cancelled", "REQUEST_CANCELLED");
    }
    await options.onActivity?.({
      agent: "context",
      status: "started",
      summary: "Loading project context."
    });
    const sources = await retrieveProjectContext(
      project,
      ownerId,
      state.goal,
      env.AI_RETRIEVAL_TOP_K,
      signal
    );
    let projectOverview: Record<string, unknown> | null = null;
    if (mongoose.connection.readyState === 1 && project.activeGeneration > 0) {
      const projectId = String(project._id);
      const scope = { ownerId, projectId, generation: project.activeGeneration };
      const [arch, files] = await Promise.all([
        ProjectArchitecture.findOne(scope).select("summary").lean().catch(() => null),
        ProjectFile.find(scope).select("filePath language category").sort({ filePath: 1 }).limit(40).lean().catch(() => [])
      ]);
      if (arch?.summary || files.length > 0) {
        const archSummary = (arch?.summary ?? {}) as Record<string, unknown>;
        projectOverview = {
          sampleFiles: files.map((file) => `${file.filePath} (${file.language}, ${file.category})`),
          detectedStack: archSummary.detectedStack ?? {},
          apiEndpointCount: Array.isArray(archSummary.apiEndpoints) ? archSummary.apiEndpoints.length : 0,
          databaseModelCount: Array.isArray(archSummary.databaseModels) ? archSummary.databaseModels.length : 0
        };
      }
    }
    if (signal.aborted) {
      throw new AppError(499, "Analysis cancelled", "REQUEST_CANCELLED");
    }
    await options.onActivity?.({
      agent: "context",
      status: "completed",
      summary: `Loaded ${sources.length} project context source${sources.length === 1 ? "" : "s"}.`
    });
    return {
      projectOverview,
      sources,
      activities: [
        { agent: "context", status: "started" as const, summary: "Loading project context." },
        {
          agent: "context",
          status: "completed" as const,
          summary: `Loaded ${sources.length} project context source${sources.length === 1 ? "" : "s"}.`
        }
      ]
    };
  })
  .addNode("planner", async (state) => {
    await options.onActivity?.({
      agent: "planner",
      status: "started",
      summary: "Planning a bounded investigation."
    });
    const plan = options.selectedAgents
      ? {
        selectedAgents: options.selectedAgents.slice(0, maxSpecialistIterations),
        rationale: "Specialist selection supplied by the approved mission plan.",
        failures: [] as AgentFailure[]
      }
      : await planSpecialists(state.goal, state.sources, signal, state.projectOverview);
    await options.onActivity?.({
      agent: "planner",
      status: plan.failures.length ? "failed" : "completed",
      summary: `Selected ${plan.selectedAgents.length} specialist agent${plan.selectedAgents.length === 1 ? "" : "s"}${plan.failures.length ? " using the bounded fallback" : ""}.`
    });
    return {
      selectedAgents: plan.selectedAgents,
      failures: plan.failures,
      summaries: { planner: `Selected ${plan.selectedAgents.length} specialist agents.` },
      activities: [
        { agent: "planner", status: "started" as const, summary: "Planning a bounded investigation." },
        {
          agent: "planner",
          status: plan.failures.length ? "failed" as const : "completed" as const,
          summary: `Selected ${plan.selectedAgents.length} specialist agents.`
        }
      ]
    };
  })
  .addNode("specialist", async (state) => {
    const agent = state.selectedAgents[state.currentIndex];
    if (!agent) return { currentIndex: state.currentIndex + 1 };
    const started: AgentActivity = { agent, status: "started", summary: `${agentDefinitions[agent].name} started.` };
    await options.onActivity?.(started);
    try {
      const result = await specialistAgents[agent].execute({
        goal: state.goal,
        project,
        ownerId,
        context: state.sources,
        projectOverview: state.projectOverview,
        signal,
        onStatus: (message) => options.onActivity?.({
          agent,
          status: "started",
          summary: message
        })
      });
      const completed: AgentActivity = {
        agent,
        status: "completed",
        summary: `${agentDefinitions[agent].name} completed. ${result.findings.length} finding${result.findings.length === 1 ? "" : "s"} discovered.`
      };
      await options.onActivity?.(completed);
      return {
        currentIndex: state.currentIndex + 1,
        findings: result.findings,
        sources: [...state.sources, ...result.sources.filter((source) =>
          !state.sources.some((existing) => existing.filePath === source.filePath &&
            existing.startLine === source.startLine && existing.endLine === source.endLine)
        )],
        summaries: { [agent]: completed.summary },
        activities: [started, completed]
      };
    } catch (error) {
      if (signal.aborted) throw error;
      console.error("Engineering specialist failed", {
        agent,
        errorType: error instanceof Error ? error.name : "UnknownError"
      });
      const failure: AgentFailure = {
        agent,
        code: "SPECIALIST_FAILED",
        message: `${agentDefinitions[agent].name} could not complete its investigation.`
      };
      await options.onActivity?.({ agent, status: "failed", summary: failure.message });
      return {
        currentIndex: state.currentIndex + 1,
        failures: [failure],
        activities: [started, { agent, status: "failed" as const, summary: failure.message }]
      };
    }
  })
  .addNode("aggregate", async (state) => {
    await options.onActivity?.({
      agent: "aggregate",
      status: "started",
      summary: "Aggregating specialist findings."
    });
    const candidates = deduplicateFindings(verifyFindings(state.findings, state.sources));
    await options.onActivity?.({
      agent: "aggregate",
      status: "completed",
      summary: `${candidates.length} evidence-backed finding${candidates.length === 1 ? "" : "s"} ready for review.`
    });
    return {
      candidateFindings: candidates,
      activities: [
        { agent: "aggregate", status: "started" as const, summary: "Aggregating specialist findings." },
        {
          agent: "aggregate",
          status: "completed" as const,
          summary: `${candidates.length} evidence-backed findings aggregated.`
        }
      ]
    };
  })
  .addNode("reviewer", async (state) => {
    const candidates = state.candidateFindings;
    let findings = candidates;
    let failures: AgentFailure[] = [];
    let status: AgentActivity["status"] = "completed";
    await options.onActivity?.({
      agent: "reviewer",
      status: "started",
      summary: `Reviewing ${candidates.length} candidate finding${candidates.length === 1 ? "" : "s"}.`
    });
    if (candidates.length > 0) {
      try {
        const evidenceFiles = new Set(candidates.flatMap((finding) => [
          ...finding.affectedFiles,
          ...finding.evidence.map((item) => item.filePath)
        ]));
        const relevantSources = state.sources.length > 10
          ? state.sources.filter((source) => evidenceFiles.has(source.filePath))
          : state.sources;
        const reviewSources = relevantSources.length > 0 ? relevantSources : state.sources.slice(0, 10);
        const model = aiProvider.createChatModel(signal).withStructuredOutput(reviewerOutputSchema);
        const reviewResult = await invokeWithRetry(() => model.invoke([
          new SystemMessage(reviewerSystemPrompt),
          new HumanMessage(JSON.stringify({
            candidates: candidates.map((finding, index) => ({ index, ...finding })),
            retrieved_project_context: reviewSources.map((source) => ({
              filePath: source.filePath,
              lines: `${source.startLine}-${source.endLine}`,
              content: source.content
            }))
          }))
        ], { signal }), signal);
        const review = reviewerOutputSchema.parse(reviewResult);
        const accepted = new Set(review.acceptedFindingIndexes);
        findings = candidates.filter((_finding, index) => accepted.has(index));
      } catch (error) {
        if (signal.aborted) throw error;
        console.error("Engineering findings reviewer failed", {
          errorType: error instanceof Error ? error.name : "UnknownError"
        });
        failures = [{
          agent: "reviewer",
          code: "REVIEWER_FAILED",
          message: "The findings reviewer could not complete its false-positive check; only deterministic evidence checks were applied."
        }];
        status = "failed";
      }
    }
    const reviewActivity: AgentActivity = {
      agent: "reviewer",
      status,
      summary: `Reviewer retained ${findings.length} of ${candidates.length} candidates after evidence checks.`
    };
    await options.onActivity?.(reviewActivity);
    return {
      reviewedFindings: deduplicateFindings(findings),
      failures,
      activities: [
        { agent: "reviewer", status: "started" as const, summary: "Reviewing candidate findings." },
        reviewActivity
      ]
    };
  })
  .addNode("prioritize", async (state) => {
    await options.onActivity?.({
      agent: "prioritize",
      status: "started",
      summary: "Prioritizing reviewed findings."
    });
    const findings = [...state.reviewedFindings].sort((left, right) =>
      severityPriority[left.severity] - severityPriority[right.severity] ||
      right.confidence - left.confidence ||
      left.title.localeCompare(right.title)
    );
    await options.onActivity?.({
      agent: "prioritize",
      status: "completed",
      summary: `${findings.length} reviewed finding${findings.length === 1 ? "" : "s"} prioritized by severity and confidence.`
    });
    return {
      finalFindings: findings,
      activities: [
        { agent: "prioritize", status: "started" as const, summary: "Prioritizing reviewed findings." },
        {
          agent: "prioritize",
          status: "completed" as const,
          summary: `${findings.length} findings prioritized.`
        }
      ]
    };
  })
  .addNode("final_report", async (state) => {
    const severityCounts = state.finalFindings.reduce<EngineeringAnalysisReport["severityCounts"]>(
      (counts, finding) => {
        counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
        return counts;
      },
      {}
    );
    const count = state.finalFindings.length;
    const report: EngineeringAnalysisReport = {
      summary: count
        ? `Investigation complete. ${count} evidence-backed finding${count === 1 ? "" : "s"} prioritized.`
        : "Investigation complete. No evidence-backed findings were retained.",
      issueCount: count,
      severityCounts
    };
    await options.onActivity?.({
      agent: "final_report",
      status: "completed",
      summary: report.summary
    });
    return {
      report,
      summaries: { final_report: report.summary },
      activities: [{ agent: "final_report", status: "completed" as const, summary: report.summary }]
    };
  })
  .addEdge(START, "context")
  .addEdge("context", "planner")
  .addConditionalEdges("planner", (state) =>
    state.selectedAgents.length > 0 ? "specialist" : "aggregate"
  )
  .addConditionalEdges("specialist", (state) =>
    state.currentIndex < state.selectedAgents.length &&
      state.currentIndex < maxSpecialistIterations ? "specialist" : "aggregate"
  )
  .addEdge("aggregate", "reviewer")
  .addEdge("reviewer", "prioritize")
  .addEdge("prioritize", "final_report")
  .addEdge("final_report", END);

export const runEngineeringAnalysis = async (input: {
  project: ProjectDocument;
  ownerId: string;
  goal: string;
  signal?: AbortSignal;
  selectedAgents?: SpecialistAgentId[];
  onActivity?: (activity: AgentActivity) => Promise<void> | void;
}): Promise<EngineeringAnalysisResult> => {
  const runId = randomUUID();
  const startedAt = Date.now();
  const timeoutSignal = AbortSignal.timeout(env.AGENT_ANALYSIS_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  try {
    const state = await makeGraph(input.project, input.ownerId, signal, {
      selectedAgents: input.selectedAgents,
      onActivity: input.onActivity
    }).compile().invoke({
      goal: input.goal
    }, { signal });
    const issues = state.finalFindings.map((finding): AgentIssue => {
      const agent = finding.category as SpecialistAgentId;
      return {
        ...finding,
        issueId: randomUUID(),
        runId,
        agent,
        status: "open",
        createdAt: new Date().toISOString()
      };
    });
    return {
      runId,
      status: state.failures.length === 0
        ? "completed"
        : state.failures.some((failure) => specialistAgentIds.includes(failure.agent as SpecialistAgentId)) &&
          issues.length === 0
          ? "failed"
          : "partial",
      selectedAgents: state.selectedAgents,
      issues,
      failures: state.failures,
      activities: state.activities,
      summaries: state.summaries,
      report: state.report,
      durationMs: Date.now() - startedAt,
      model: env.OLLAMA_CHAT_MODEL
    };
  } catch (error) {
    if (signal.aborted) {
      throw new AppError(499, "The analysis was cancelled or exceeded its time limit", "ANALYSIS_CANCELLED_OR_TIMED_OUT");
    }
    throw error;
  }
};

export const persistEngineeringAnalysisResult = async (input: {
  ownerId: string;
  projectId: unknown;
  goal: string;
  result: EngineeringAnalysisResult;
}) => {
  await AnalysisRun.create({
    runId: input.result.runId,
    ownerId: input.ownerId,
    projectId: input.projectId,
    goal: input.goal,
    status: input.result.status,
    selectedAgents: input.result.selectedAgents,
    summaries: input.result.summaries,
    activities: input.result.activities,
    failures: input.result.failures,
    report: input.result.report,
    issueCount: input.result.issues.length,
    durationMs: input.result.durationMs,
    model: input.result.model
  });
  if (input.result.issues.length > 0) {
    await EngineeringIssue.insertMany(input.result.issues.map((issue) => ({
      ...issue,
      ownerId: input.ownerId,
      projectId: input.projectId
    })));
  }
};
