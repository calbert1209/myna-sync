import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, "../myna-sync-server");

let serverProc: ChildProcess | undefined;
let serverTmpDir: string | undefined;

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Failed to allocate ephemeral port")));
      }
    });
  });
}

async function waitForHealth(
  endpoint: string,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${endpoint}/_health`);
      if (res.ok) {
        return;
      }
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `myna-sync-server did not become healthy at ${endpoint}/_health within ${timeoutMs}ms`
  );
}

export const config: WebdriverIO.Config = {
  runner: "local",
  specs: ["./e2e/specs/**/*.e2e.ts"],
  maxInstances: 1,
  capabilities: [
    {
      browserName: "obsidian",
      "wdio:obsidianOptions": {
        installerVersion: "latest",
        plugins: ["dist"],
        vault: "./e2e/vaults/empty",
      },
    },
  ],
  framework: "mocha",
  services: ["obsidian"],
  reporters: ["spec"],
  mochaOpts: {
    ui: "bdd",
    timeout: 120_000,
  },
  logLevel: "warn",

  onPrepare: async () => {
    if (process.env.MYNA_ENDPOINT && process.env.MYNA_TOKEN) {
      await waitForHealth(process.env.MYNA_ENDPOINT.replace(/\/+$/, ""));
      return;
    }

    serverTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myna-e2e-server-"));
    const binaryPath = path.join(serverTmpDir, "myna-sync-server");
    const storageDir = path.join(serverTmpDir, "storage");
    fs.mkdirSync(storageDir, { recursive: true });

    execFileSync("go", ["build", "-tags", "localonly", "-o", binaryPath, "."], {
      cwd: serverDir,
      stdio: "inherit",
    });

    const port = await getFreePort();
    const authSecret = crypto.randomBytes(32).toString("hex");
    const endpoint = `http://127.0.0.1:${port}`;

    const env = {
      ...process.env,
      BIND_HOST: "127.0.0.1",
      PORT: String(port),
      STORAGE_BACKEND: "local",
      LOCAL_STORAGE_DIR: storageDir,
      MYNA_AUTH_SECRET: authSecret,
      MYNA_UPLOAD_SECRET: authSecret,
    };

    serverProc = spawn(binaryPath, [], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    serverProc.stderr?.on("data", (chunk: Buffer) => {
      if (process.env.DEBUG_E2E_SERVER) {
        process.stderr.write(`[myna-sync-server] ${chunk.toString()}`);
      }
    });

    await waitForHealth(endpoint);

    const token = execFileSync(
      binaryPath,
      ["token", "mint", "--user", "e2e-test"],
      {
        env,
        encoding: "utf-8",
      }
    ).trim();

    if (!token) {
      throw new Error("Failed to mint e2e-test Bearer token");
    }

    const limitedToken = execFileSync(
      binaryPath,
      ["token", "mint", "--user", "e2e-limited", "--max-file-mb", "5"],
      {
        env,
        encoding: "utf-8",
      }
    ).trim();

    if (!limitedToken) {
      throw new Error("Failed to mint e2e-limited Bearer token");
    }

    process.env.MYNA_ENDPOINT = endpoint;
    process.env.MYNA_TOKEN = token;
    process.env.MYNA_LIMITED_TOKEN = limitedToken;
  },

  onComplete: async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (serverProc && !serverProc.killed) {
            serverProc.kill("SIGKILL");
          }
          resolve();
        }, 3000);
        serverProc?.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (serverTmpDir) {
      fs.rmSync(serverTmpDir, { recursive: true, force: true });
    }
  },
};
