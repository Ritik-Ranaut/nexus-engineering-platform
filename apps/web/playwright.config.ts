import fs from "node:fs";
import path from "node:path";
import { chromium, defineConfig } from "@playwright/test";

const resolveBrowserExecutable = (): string | undefined => {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) {
    return defaultPath;
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const cachedCandidates = [
      path.join(localAppData, "ms-playwright", "chromium_headless_shell-1228", "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
      path.join(localAppData, "ms-playwright", "chromium-1228", "chrome-win64", "chrome.exe")
    ];
    for (const candidate of cachedCandidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  const systemCandidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  ];
  return systemCandidates.find((candidate) => fs.existsSync(candidate));
};

const webPort = Number(process.env.E2E_WEB_PORT ?? "4174");
const baseURL = `http://127.0.0.1:${webPort}`;
const executablePath = resolveBrowserExecutable();

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000
  },
  reporter: [["list"]],
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    launchOptions: executablePath ? { executablePath } : undefined
  },
  webServer: {
    command: "npx tsx e2e/e2e-server.ts",
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: "pipe",
    stderr: "pipe"
  }
});
