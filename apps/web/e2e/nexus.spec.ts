import { expect, test, type Page } from "@playwright/test";

const attachErrorCollectors = (page: Page) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const serverErrors: string[] = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 500 && !res.url().includes("/api/auth/login")) {
      serverErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  return { pageErrors, consoleErrors, serverErrors };
};

test.describe("NEXUS End-to-End UI & Responsive Suite", () => {
  test("authenticates, handles invalid login, persists session on reload, and signs out", async ({ page }) => {
    const errors = attachErrorCollectors(page);
    const email = `e2e-auth-${Date.now()}@example.com`;
    const password = "correct-horse-battery-e2e";

    await page.goto("/workspace");
    await expect(page).toHaveURL(/\/login$/);

    await page.getByRole("link", { name: /create an? account|sign up|register/i }).first().click();
    await expect(page).toHaveURL(/\/register$/);

    await page.getByPlaceholder("Ada Lovelace").fill("E2E Playwright User");
    await page.getByPlaceholder("you@company.com").fill(email);
    await page.getByPlaceholder("At least 12 characters").fill(password);
    await page.getByRole("button", { name: /create account/i }).click();

    await expect(page).toHaveURL(/\/workspace$/);
    await expect(page.getByText("Monitoring & Health")).toBeVisible();

    await page.reload();
    await expect(page).toHaveURL(/\/workspace$/);
    await expect(page.getByText("E2E Playwright User")).toBeVisible();

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);

    await page.goto("/workspace");
    await expect(page).toHaveURL(/\/login$/);

    // Verify invalid login error feedback cleanly without crashing UI
    await page.getByPlaceholder("you@company.com").fill(email);
    await page.getByPlaceholder("Enter your password").fill("wrong-password-123");
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page.getByRole("alert")).toBeVisible();

    // Sign back in with valid credentials
    await page.getByPlaceholder("Enter your password").fill(password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL(/\/workspace$/);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.serverErrors).toEqual([]);
  });

  test("executes full project ingestion, intelligence, AI chat, findings, fixes, reports, testing, log debugger & monitoring workflows", async ({ page }) => {
    const errors = attachErrorCollectors(page);
    const email = `e2e-flow-${Date.now()}@example.com`;
    const password = "correct-horse-battery-e2e";

    await page.goto("/register");
    await page.getByPlaceholder("Ada Lovelace").fill("Flow Architect");
    await page.getByPlaceholder("you@company.com").fill(email);
    await page.getByPlaceholder("At least 12 characters").fill(password);
    await page.getByRole("button", { name: /create account/i }).click();
    await expect(page).toHaveURL(/\/workspace$/);
    errors.consoleErrors.length = 0;

    // Upload local files via Local Folder / Files tab
    await page.getByRole("tab", { name: "Local Folder / Files" }).click();
    await page.getByPlaceholder("e.g. Payments Microservice").fill("Playwright Sample Repo");

    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.setInputFiles([
      {
        name: "src/server.ts",
        mimeType: "text/typescript",
        buffer: Buffer.from([
          'import { getHealth } from "./routes";',
          "export function runUnsafe(payload: string) {",
          "  return eval(payload);",
          "}",
          "export const started = getHealth();"
        ].join("\n"))
      },
      {
        name: "src/routes.ts",
        mimeType: "text/typescript",
        buffer: Buffer.from([
          "export function getHealth() {",
          '  return fetch("/api/health");',
          "}"
        ].join("\n"))
      },
      {
        name: "package.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify({
          name: "playwright-sample-repo",
          dependencies: { express: "^4.21.2" }
        }, null, 2))
      }
    ]);

    await expect(page.getByText(/3 eligible files selected/i)).toBeVisible();
    await page.getByRole("button", { name: /import and analyze project/i }).click();

    const projectCard = page.locator(".project-intelligence-card").filter({ hasText: "Playwright Sample Repo" });
    await expect(projectCard).toBeVisible();
    await expect(projectCard.locator("a", { hasText: "Overview" })).toBeVisible({ timeout: 20_000 });

    // Rename project via ConfirmModal
    await projectCard.getByRole("button", { name: "Rename" }).click();
    const renameDialog = page.getByRole("dialog");
    await expect(renameDialog).toBeVisible();
    await renameDialog.locator("input").fill("Playwright Renamed Repo");
    await renameDialog.getByRole("button", { name: /save/i }).click();
    const renamedCard = page.locator(".project-intelligence-card").filter({ hasText: "Playwright Renamed Repo" });
    await expect(renamedCard).toBeVisible();

    // 1. Project Overview
    await renamedCard.locator("a", { hasText: "Overview" }).click();
    await expect(page).toHaveURL(/\/projects\/[^/]+\/overview$/);
    await expect(page.getByRole("heading", { name: "Playwright Renamed Repo" })).toBeVisible();
    await expect(page.getByLabel("Project metrics")).toBeVisible();

    const projectId = page.url().match(/\/projects\/([^/]+)\//)?.[1];
    expect(projectId).toBeTruthy();

    // 2. Code Explorer & Semantic Vector Search
    await page.getByRole("link", { name: /Code & Search/i }).click();
    await expect(page).toHaveURL(/\/explorer$/);
    await page.getByPlaceholder(/Search by concept or behavior/i).fill("server entry point eval");
    await page.getByRole("button", { name: "Semantic Search" }).click();
    await expect(page.locator(".nx-semantic-results")).toBeVisible();
    await page.locator(".nx-semantic-hit").first().click();
    await expect(page.locator(".code-view-body")).toBeVisible();

    // 3. Architecture Explorer
    await page.getByRole("link", { name: /Architecture/i }).first().click();
    await expect(page).toHaveURL(/\/architecture$/);
    await expect(page.getByLabel("Architecture relationship graph")).toBeVisible();
    await page.getByRole("button", { name: "Zoom in" }).click();
    await page.getByRole("button", { name: "Reset pan and zoom" }).click();
    await page.getByText(/Frontend → Backend API Mappings/i).waitFor();

    // 4. AI Engineering Assistant (SSE chat + citation + delete conversation)
    await page.getByRole("link", { name: /Assistant/i }).first().click();
    await expect(page).toHaveURL(/\/chat$/);
    await page.getByLabel("Ask a question about this project").fill("How does the server entry point work?");
    await page.locator('button[type="submit"]').click();
    await expect(page.locator(".chat-message.message-assistant").first()).toContainText("server", { timeout: 15_000 });

    const convDeleteBtn = page.locator('button[aria-label^="Delete conversation "]').first();
    await expect(convDeleteBtn).toBeVisible();
    await convDeleteBtn.click();
    await page.getByRole("dialog").getByRole("button", { name: /delete/i }).click();

    // 5. Findings & Fix Proposal + .patch Export + ConfirmModal Approval
    await page.getByRole("link", { name: /Findings/i }).first().click();
    await expect(page).toHaveURL(/\/issues$/);

    // Wait for static/auto analysis issues or trigger run if empty
    const hasRunPrompt = await page.getByRole("button", { name: /run analysis/i }).isVisible().catch(() => false);
    if (hasRunPrompt && (await page.locator(".issue-card").count()) === 0) {
      await page.getByRole("button", { name: /run analysis/i }).click();
    }
    await expect(page.locator(".issue-card").first()).toBeVisible({ timeout: 20_000 });
    await page.locator(".issue-card").first().click();
    await page.getByRole("link", { name: /Generate fix proposal/i }).click();

    await expect(page).toHaveURL(/\/fixes/);
    await page.getByRole("button", { name: /Generate fix proposal/i }).click();
    await expect(page.locator(".fix-file-diff").first()).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "Export .patch bundle" }).click();
    await expect(page.locator(".nx-patch-bundle")).toBeVisible();

    await page.getByRole("button", { name: "Approve for tracking" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve proposal" }).click();
    await expect(page.locator(".verification-step-done", { hasText: "FIX APPROVED" })).toBeVisible();

    // Phase 6 & 8: Apply to isolated branch -> Verify syntax & security -> Rollback cleanly
    await page.getByRole("button", { name: "Apply to isolated branch" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Apply to isolated branch" }).click();
    await expect(page.locator(".verification-step-done", { hasText: "FIX APPLIED" })).toBeVisible();

    await page.getByRole("button", { name: "Verify applied change" }).click();
    await expect(page.locator(".verification-run").first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".verification-run").first().locator(".verification-check-passed")).toHaveCount(2);

    await page.getByRole("button", { name: "Rollback isolated branch" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm rollback" }).click();
    await expect(page.getByText(/Rollback: SUCCEEDED/i)).toBeVisible();

    // 6. Reports + Delete Report Modal
    await page.getByRole("link", { name: /Reports/i }).first().click();
    await expect(page).toHaveURL(/\/reports$/);
    await page.getByRole("button", { name: /Generate report/i }).click();
    await expect(page.locator(".report-detail-header")).toBeVisible({ timeout: 20_000 });
    await page.locator(".report-actions").getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete report" }).click();
    await expect(page.getByText("Report deleted")).toBeVisible();

    // 7. Testing Engine
    await page.getByRole("link", { name: /Testing/i }).first().click();
    await expect(page).toHaveURL(/\/testing$/);
    await expect(page.getByRole("heading", { name: /Untested Modules/i })).toBeVisible();
    await page.getByRole("button", { name: "Draft tests" }).first().click();
    await expect(page.locator(".nx-generated-test")).toBeVisible({ timeout: 15_000 });

    // 8. Log Debugger & Runtime Monitoring
    await page.getByRole("link", { name: /Log Debugger/i }).first().click();
    await expect(page).toHaveURL(/\/debug$/);
    await page.getByLabel("Runtime logs to analyze").fill("ERROR ECONNREFUSED 127.0.0.1:27017 at runUnsafe (src/server.ts:3:10)");
    await page.getByRole("button", { name: /Parse & Diagnose Logs/i }).click();
    await expect(page.locator(".nx-debug-results")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("link", { name: "Monitoring & Health" }).click();
    await expect(page).toHaveURL(/\/monitoring$/);
    await expect(page.getByRole("heading", { name: "Service Health Matrix" })).toBeVisible();
    await expect(page.getByText("Observed Requests")).toBeVisible();

    // 9. Delete project cleanup on Workspace
    await page.getByRole("link", { name: "Projects" }).click();
    await expect(page).toHaveURL(/\/workspace$/);
    const cardToDelete = page.locator(".project-intelligence-card").filter({ hasText: "Playwright Renamed Repo" });
    await cardToDelete.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog").getByRole("button", { name: /delete/i }).click();
    await expect(cardToDelete).toHaveCount(0);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
    expect(errors.serverErrors).toEqual([]);
  });

  test("renders cleanly without horizontal overflow across Desktop, Laptop, Tablet, and Mobile viewports and toggles mobile navigation", async ({ page }) => {
    const errors = attachErrorCollectors(page);
    const email = `e2e-resp-${Date.now()}@example.com`;
    const password = "correct-horse-battery-e2e";

    await page.goto("/register");
    await page.getByPlaceholder("Ada Lovelace").fill("Responsive QA");
    await page.getByPlaceholder("you@company.com").fill(email);
    await page.getByPlaceholder("At least 12 characters").fill(password);
    await page.getByRole("button", { name: /create account/i }).click();
    await expect(page).toHaveURL(/\/workspace$/);
    errors.consoleErrors.length = 0;

    // Seed one quick project so project routes are active
    await page.getByRole("tab", { name: "Local Folder / Files" }).click();
    await page.getByPlaceholder("e.g. Payments Microservice").fill("Responsive Test Repo");
    await page.locator('input[type="file"]').first().setInputFiles([
      {
        name: "src/index.ts",
        mimeType: "text/typescript",
        buffer: Buffer.from("export const appReady = true;\n")
      }
    ]);
    await page.getByRole("button", { name: /import and analyze project/i }).click();
    const card = page.locator(".project-intelligence-card").filter({ hasText: "Responsive Test Repo" });
    await expect(card.locator("a", { hasText: "Overview" })).toBeVisible({ timeout: 20_000 });
    await card.locator("a", { hasText: "Overview" }).click();
    await expect(page).toHaveURL(/\/overview$/);

    const projectId = page.url().match(/\/projects\/([^/]+)\//)?.[1];
    expect(projectId).toBeTruthy();

    const routesToCheck = [
      "/workspace",
      "/monitoring",
      `/projects/${projectId}/overview`,
      `/projects/${projectId}/architecture`,
      `/projects/${projectId}/fixes`
    ];

    const viewports = [
      { name: "desktop", width: 1440, height: 900, mobileMenu: false },
      { name: "laptop", width: 1280, height: 720, mobileMenu: false },
      { name: "tablet", width: 768, height: 1024, mobileMenu: true },
      { name: "mobile", width: 390, height: 844, mobileMenu: true }
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const route of routesToCheck) {
        await page.goto(route);
        await expect(page.locator(".nx-app-shell")).toBeVisible();
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth
        }));
        expect(
          overflow.scrollWidth,
          `Horizontal overflow on ${route} at ${vp.name} (${vp.width}x${vp.height})`
        ).toBeLessThanOrEqual(overflow.innerWidth + 2);
      }

      if (vp.mobileMenu) {
        const menuToggle = page.getByRole("button", { name: "Toggle navigation menu" });
        await expect(menuToggle).toBeVisible();
        await menuToggle.click();
        await expect(page.locator(".nx-sidebar.nx-sidebar-open")).toBeVisible();
        await page.getByRole("button", { name: "Close navigation menu" }).click();
        await expect(page.locator(".nx-sidebar.nx-sidebar-open")).toHaveCount(0);
      }
    }

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
    expect(errors.serverErrors).toEqual([]);
  });
});
