import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import type { Logger } from "pino";
import { ZodError } from "zod";

import { AdminService } from "./admin-service.js";
import type { LoadedConfig } from "./types.js";
import { nowIso } from "./utils.js";

const ADMIN_ASSETS = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/admin.css", { file: "admin.css", type: "text/css; charset=utf-8" }],
  ["/admin.js", { file: "admin.js", type: "application/javascript; charset=utf-8" }],
  ["/favicon.svg", { file: "favicon.svg", type: "image/svg+xml; charset=utf-8" }],
]);

function isLoopback(address: string | undefined): boolean {
  if (!address) {
    return false;
  }

  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(payload));
}

function sendText(res: http.ServerResponse, statusCode: number, body: string): void {
  res.statusCode = statusCode;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(body);
}

function setAdminHeaders(res: http.ServerResponse, contentType: string): void {
  res.setHeader("content-type", contentType);
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'",
  );
}

function quotePowerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function getAutoStartFilePath(taskName = "Wechat2Codex"): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", `${taskName}.vbs`);
}

function getAutoStartStatus(taskName = "Wechat2Codex"): { taskName: string; installed: boolean; launcherPath: string } {
  const launcherPath = getAutoStartFilePath(taskName);
  return {
    taskName,
    installed: fs.existsSync(launcherPath),
    launcherPath,
  };
}

async function runServiceScriptAction(
  rootDir: string,
  serviceAction: "InstallAutoStart" | "UninstallAutoStart" | "Status",
): Promise<{ stdout: string; stderr: string }> {
  const scriptPath = path.resolve(rootDir, "scripts", "wechat2codex-service.ps1");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Service script not found: ${scriptPath}`);
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-ServiceAction", serviceAction],
      {
        cwd: rootDir,
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `Service action failed with code ${code}`));
        return;
      }

      resolve({
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

function scheduleServiceRestart(rootDir: string, logger: Logger): void {
  const scriptPath = path.resolve(rootDir, "scripts", "wechat2codex-service.ps1");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Restart script not found: ${scriptPath}`);
  }

  const quotedScriptPath = quotePowerShellString(scriptPath);
  const restartCommand = [
    "Start-Sleep -Milliseconds 700",
    `& ${quotedScriptPath} -ServiceAction Stop`,
    "Start-Sleep -Seconds 2",
    `& ${quotedScriptPath} -ServiceAction Start`,
  ].join("; ");
  const bootstrapCommand = [
    "Start-Process",
    "powershell.exe",
    "-WindowStyle Hidden",
    "-ArgumentList",
    `@('-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-Command',${quotePowerShellString(restartCommand)})`,
  ].join(" ");

  const child = spawn(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", bootstrapCommand],
    {
      cwd: rootDir,
      stdio: "ignore",
      windowsHide: true,
    },
  );

  child.unref();
  child.on("error", (error) => {
    logger.error({ error, scriptPath }, "Admin restart runner failed");
  });
  logger.info({ scriptPath }, "Admin restart scheduled");
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buffer);
    total += buffer.length;

    if (total > 5 * 1024 * 1024) {
      throw new Error("Request body is too large.");
    }
  }

  const body = Buffer.concat(chunks).toString("utf8").trim();
  return body ? JSON.parse(body) : {};
}

export async function startHttpServer(
  config: LoadedConfig,
  adminService: AdminService,
  logger: Logger,
  options?: {
    feishuWebhookHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  },
): Promise<http.Server> {
  const publicDir = path.resolve(config.rootDir, "public");

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }

      const url = new URL(req.url, "http://127.0.0.1");
      const pathname = url.pathname;
      const localAdminRequest = pathname.startsWith("/api/admin") || ADMIN_ASSETS.has(pathname);

      if (pathname === "/health" || pathname === "/ready") {
        sendJson(res, 200, {
          ok: true,
          now: nowIso(),
          ...adminService.getHealthPayload(),
        });
        return;
      }

      if (pathname === "/webhook/feishu/event" && options?.feishuWebhookHandler) {
        options.feishuWebhookHandler(req, res);
        return;
      }

      if (localAdminRequest && !isLoopback(req.socket.remoteAddress)) {
        sendText(res, 403, "Admin UI is available on localhost only.");
        return;
      }

      if (pathname === "/api/admin/state") {
        if (req.method !== "GET") {
          sendText(res, 405, "Method Not Allowed");
          return;
        }

        sendJson(res, 200, adminService.getSnapshot());
        return;
      }

      if (pathname === "/api/admin/config") {
        if (req.method !== "PUT") {
          sendText(res, 405, "Method Not Allowed");
          return;
        }

        const payload = await readJsonBody(req);
        const snapshot = adminService.saveSettings(payload);
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/api/admin/restart") {
        if (req.method !== "POST") {
          sendText(res, 405, "Method Not Allowed");
          return;
        }

        sendJson(res, 202, {
          ok: true,
          restarting: true,
          message: "正在重启服务，页面会自动等待它重新连上。",
        });

        setTimeout(() => {
          try {
            scheduleServiceRestart(config.rootDir, logger);
          } catch (error) {
            logger.error({ error }, "Failed to schedule admin restart");
          }
        }, 250);
        return;
      }

      if (pathname === "/api/admin/wechat-login/start") {
        if (req.method !== "POST") {
          sendText(res, 405, "Method Not Allowed");
          return;
        }

        sendJson(res, 200, await adminService.startWechatLogin());
        return;
      }

      if (pathname === "/api/admin/wechat-login/status") {
        if (req.method !== "GET") {
          sendText(res, 405, "Method Not Allowed");
          return;
        }

        const qrcode = url.searchParams.get("qrcode") ?? "";
        sendJson(res, 200, await adminService.getWechatLoginStatus(qrcode));
        return;
      }

      if (pathname === "/api/admin/storage") {
        if (req.method !== "POST") {
          sendText(res, 405, "Method Not Allowed");
          return;
        }

        const payload = await readJsonBody(req);
        const snapshot = adminService.deleteStoredData(payload);
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/api/admin/autostart") {
        if (req.method === "GET") {
          sendJson(res, 200, getAutoStartStatus());
          return;
        }

        if (req.method !== "POST") {
          sendText(res, 405, "Method Not Allowed");
          return;
        }

        const payload = (await readJsonBody(req)) as { action?: string };
        const action = String(payload.action || "").trim().toLowerCase();
        if (action !== "install" && action !== "uninstall") {
          sendJson(res, 400, { error: "Action must be install or uninstall." });
          return;
        }

        await runServiceScriptAction(
          config.rootDir,
          action === "install" ? "InstallAutoStart" : "UninstallAutoStart",
        );

        const status = getAutoStartStatus();
        sendJson(res, 200, {
          ...status,
          message: status.installed ? "已安装开机自启动。" : "已取消开机自启动。",
        });
        return;
      }

      const asset = ADMIN_ASSETS.get(pathname);
      if (asset) {
        const filePath = path.join(publicDir, asset.file);
        if (!fs.existsSync(filePath)) {
          sendText(res, 404, "Not Found");
          return;
        }

        setAdminHeaders(res, asset.type);
        res.end(fs.readFileSync(filePath));
        return;
      }

      sendText(res, 404, "Not Found");
    } catch (error) {
      if (error instanceof SyntaxError) {
        sendJson(res, 400, { error: "JSON body is invalid." });
        return;
      }

      if (error instanceof ZodError) {
        sendJson(res, 400, {
          error: "Configuration validation failed.",
          issues: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        });
        return;
      }

      logger.error({ error }, "HTTP request failed");
      sendJson(res, 500, { error: error instanceof Error ? error.message : "Internal Server Error" });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.service.port, () => resolve());
  });

  logger.info({ port: config.service.port }, "HTTP server started");
  return server;
}
