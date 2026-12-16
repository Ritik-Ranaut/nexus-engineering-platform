import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const repoRoot = path.resolve(webRoot, "../..");
const webDist = path.join(webRoot, "dist");
const apiPkgPath = path.join(repoRoot, "apps/api/package.json");
const webPort = Number(process.env.E2E_WEB_PORT ?? "4174");
const originUrl = `http://127.0.0.1:${webPort}`;

const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const buildChatCompletion = (messages: Array<{ role?: string; content?: string }>) => {
  const joined = messages.map((m) => m.content ?? "").join("\n");

  if (joined.includes("Generate a minimal code fix proposal for the supplied engineering finding.")) {
    const jsonMarker = "Context follows as JSON:\n";
    const idx = joined.indexOf(jsonMarker);
    let editableFile: { filePath: string; content: string } | undefined;
    if (idx >= 0) {
      try {
        const ctx = JSON.parse(joined.slice(idx + jsonMarker.length)) as {
          editableFiles?: Array<{ filePath: string; content: string }>;
        };
        editableFile = ctx.editableFiles?.[0];
      } catch {
        editableFile = undefined;
      }
    }
    if (editableFile) {
      const updated = editableFile.content.includes("eval(")
        ? editableFile.content.replace(/eval\([^)]*\)/g, "JSON.parse(payload)")
        : `// Reviewed safe refinement\n${editableFile.content}`;
      return JSON.stringify({
        rootCause: "Dynamic code evaluation via eval() executes untrusted payload strings.",
        explanation: "Replaced eval() invocation with deterministic JSON.parse(payload) parsing.",
        sideEffects: ["Non-JSON payloads now throw a SyntaxError rather than executing code."],
        assumptions: ["Caller expects structured JSON input."],
        changes: [
          {
            filePath: editableFile.filePath,
            proposedContent: updated
          }
        ]
      });
    }
  }

  if (joined.includes("runtime logs") || joined.includes("root cause") || joined.includes("stack trace")) {
    return JSON.stringify({
      summary: "Identified database/model connection failure in runtime trace.",
      probableRootCause: "Downstream connection refused or unhandled async error at referenced frame.",
      recommendedFix: "Validate endpoint reachability and guard async calls with structured retry handling.",
      confidence: "high",
      affectedModules: ["src/server.ts"]
    });
  }

  if (joined.includes("specialist") || joined.includes("Select up to") || joined.includes("agents")) {
    return JSON.stringify({
      agents: ["code_quality", "security"],
      rationale: "Selected security and code quality checks matching static findings.",
      findings: []
    });
  }

  if (joined.includes("findings") || joined.includes("reviewer") || joined.includes("prioritize")) {
    return JSON.stringify({
      findings: [],
      summary: "Completed bounded review of indexed sources."
    });
  }

  if (joined.includes("Vitest") || joined.includes("test suite") || joined.includes("Generate unit tests")) {
    return [
      "```ts",
      'import { describe, it, expect } from "vitest";',
      "",
      'describe("generated unit suite", () => {',
      '  it("verifies core export contract", () => {',
      "    expect(true).toBe(true);",
      "  });",
      "});",
      "```"
    ].join("\n");
  }

  return "The Express server entry point configures health and project routes [S1] in src/server.ts.";
};

const createLocalOllamaServer = () =>
  http.createServer(async (req, res) => {
    const reqUrl = (req.url ?? "/").split("?")[0]!;
    const raw = await readBody(req);
    const parsed = raw.length ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};

    if (req.method === "GET" && reqUrl === "/api/tags") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        models: [{ name: "test-chat:latest" }, { name: "test-embed:latest" }]
      }));
      return;
    }

    if (req.method === "POST" && reqUrl === "/api/show") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ capabilities: ["completion", "embedding"] }));
      return;
    }

    if (req.method === "POST" && reqUrl === "/api/embed") {
      const input = parsed.input;
      const items = Array.isArray(input) ? input : [String(input ?? "")];
      const embeddings = items.map((_, i) => [0.85, 0.4 + (i % 3) * 0.05, 0.32]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model: "test-embed:latest", embeddings }));
      return;
    }

    if (req.method === "POST" && reqUrl === "/api/chat") {
      const messages = Array.isArray(parsed.messages)
        ? (parsed.messages as Array<{ role?: string; content?: string }>)
        : [];
      const content = buildChatCompletion(messages);
      const stream = parsed.stream !== false;
      if (stream) {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        const midpoint = Math.max(1, Math.floor(content.length / 2));
        const parts = [content.slice(0, midpoint), content.slice(midpoint)];
        for (const chunk of parts) {
          if (!chunk) continue;
          res.write(`${JSON.stringify({
            model: "test-chat:latest",
            created_at: new Date().toISOString(),
            message: { role: "assistant", content: chunk },
            done: false
          })}\n`);
        }
        res.write(`${JSON.stringify({
          model: "test-chat:latest",
          created_at: new Date().toISOString(),
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 14,
          eval_count: 24
        })}\n`);
        res.end();
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        model: "test-chat:latest",
        created_at: new Date().toISOString(),
        message: { role: "assistant", content },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 14,
        eval_count: 24
      }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

async function main() {
  if (!fs.existsSync(webDist)) {
    throw new Error(`Missing built frontend at ${webDist}. Run npm run build first.`);
  }
  const apiAppFile = path.join(repoRoot, "apps/api/dist/app.js");
  if (!fs.existsSync(apiAppFile)) {
    throw new Error(`Missing built API at ${apiAppFile}. Run npm run build first.`);
  }

  const ollamaServer = createLocalOllamaServer();
  await new Promise<void>((resolve) => ollamaServer.listen(0, "127.0.0.1", () => resolve()));
  const ollamaPort = (ollamaServer.address() as { port: number }).port;

  process.env.NODE_ENV = "test";
  process.env.PORT = "4199";
  process.env.JWT_SECRET = "playwright-e2e-secret-for-nexus-auth-32chars";
  process.env.JWT_EXPIRES_IN_SECONDS = "900";
  process.env.WEB_ORIGIN = originUrl;
  process.env.AI_PROVIDER = "ollama";
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${ollamaPort}`;
  process.env.LLM_MODEL = "test-chat:latest";
  process.env.EMBEDDING_MODEL = "test-embed:latest";
  process.env.AI_VECTOR_DIMENSIONS = "3";
  process.env.AI_REQUEST_TIMEOUT_MS = "5000";
  process.env.AI_CHAT_RETRIES = "0";
  process.env.AI_EMBEDDING_RETRIES = "0";
  process.env.AGENT_ANALYSIS_TIMEOUT_MS = "15000";
  if (process.platform === "win32" && !process.env.MONGOMS_SYSTEM_BINARY) {
    const systemMongod = "C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe";
    if (fs.existsSync(systemMongod)) {
      process.env.MONGOMS_SYSTEM_BINARY = systemMongod;
    }
  }

  const req = createRequire(apiPkgPath);
  const mongoose = req("mongoose") as typeof import("mongoose");
  const { MongoMemoryServer } = req("mongodb-memory-server") as typeof import("mongodb-memory-server");
  const database = await MongoMemoryServer.create();
  process.env.MONGODB_URI = database.getUri();
  await mongoose.connect(process.env.MONGODB_URI);

  const { createApp } = await import(pathToFileURL(apiAppFile).href);
  const { attachMissionSocket, closeMissionSocket } = await import(
    pathToFileURL(path.join(repoRoot, "apps/api/dist/realtime/mission-socket.js")).href
  );

  const apiApp = createApp();
  const apiServer = http.createServer(apiApp);
  attachMissionSocket(apiServer);
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", () => resolve()));
  const apiPort = (apiServer.address() as { port: number }).port;

  const gatewayServer = http.createServer(async (reqIncoming, resOutgoing) => {
    const reqUrl = reqIncoming.url ?? "/";
    if (reqUrl.startsWith("/api/") || reqUrl === "/api" || reqUrl.startsWith("/socket.io")) {
      const headers = { ...reqIncoming.headers, host: `127.0.0.1:${apiPort}` };
      const proxyReq = http.request(
        {
          hostname: "127.0.0.1",
          port: apiPort,
          path: reqUrl,
          method: reqIncoming.method,
          headers
        },
        (proxyRes) => {
          resOutgoing.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(resOutgoing);
        }
      );
      proxyReq.on("error", () => {
        if (!resOutgoing.headersSent) {
          resOutgoing.writeHead(502);
        }
        resOutgoing.end("API proxy error");
      });
      reqIncoming.pipe(proxyReq);
      return;
    }

    const urlPath = reqUrl.split("?")[0]!;
    const safeRel = path.posix.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, "").replace(/^\/+/, "");
    const targetFile = path.join(webDist, safeRel || "index.html");
    try {
      const stat = await fsp.stat(targetFile);
      if (stat.isFile()) {
        const ext = path.extname(targetFile);
        resOutgoing.writeHead(200, { "Content-Type": contentTypes[ext] ?? "application/octet-stream" });
        fs.createReadStream(targetFile).pipe(resOutgoing);
        return;
      }
    } catch {
      // Fallback to SPA index.html
    }

    const html = await fsp.readFile(path.join(webDist, "index.html"));
    resOutgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    resOutgoing.end(html);
  });

  gatewayServer.on("upgrade", (reqUpgrade, clientSocket, head) => {
    const upstream = net.connect(apiPort, "127.0.0.1", () => {
      const rawHeaders = Object.entries(reqUpgrade.headers)
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((val) => `${k}: ${val}`) : v !== undefined ? [`${k}: ${v}`] : []))
        .join("\r\n");
      upstream.write(`${reqUpgrade.method ?? "GET"} ${reqUpgrade.url ?? "/"} HTTP/${reqUpgrade.httpVersion}\r\n${rawHeaders}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  await new Promise<void>((resolve) => gatewayServer.listen(webPort, "127.0.0.1", () => resolve()));
  console.log(`[E2E_SERVER_READY] ${originUrl} (api:${apiPort}, ollama:${ollamaPort})`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 1500);
    forceTimer.unref();
    try {
      gatewayServer.closeAllConnections?.();
      apiServer.closeAllConnections?.();
      ollamaServer.closeAllConnections?.();
      await Promise.race([closeMissionSocket(), new Promise((r) => setTimeout(r, 400))]);
      gatewayServer.close();
      apiServer.close();
      ollamaServer.close();
      await Promise.race([mongoose.disconnect(), new Promise((r) => setTimeout(r, 400))]);
      await Promise.race([database.stop(), new Promise((r) => setTimeout(r, 600))]);
    } catch {
      // Ignore teardown errors
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGHUP", () => void shutdown());
  process.stdin.on("end", () => void shutdown());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
