import { spawn } from "node:child_process";

import type { Logger } from "pino";

import type { LoadedConfig, ProviderAdapter, ProviderRunParams, ProviderRunSummary } from "../types.js";

function stripAnsi(value: string): string {
  return value.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "").replace(/\x1B\][^\x07]*\x07/g, "").replace(/\r/g, "");
}

export class ClaudeProvider implements ProviderAdapter {
  readonly key = "claude" as const;
  readonly displayName = "Claude";

  constructor(
    private readonly config: LoadedConfig,
    private readonly logger: Logger,
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async runTask(params: ProviderRunParams): Promise<ProviderRunSummary> {
    const { prompt, project, existingSessionId, onSessionId } = params;
    const settings = this.config.providers.claude;

    return await new Promise<ProviderRunSummary>((resolve, reject) => {
      const args = ["-p", prompt, "--output-format", "json"];

      switch (settings.permissionMode) {
        case "bypassPermissions":
          args.push("--dangerously-skip-permissions");
          break;
        case "plan":
          args.push("--permission-mode", "plan");
          break;
        default:
          break;
      }

      args.push("--max-turns", String(settings.maxTurns));
      args.push("--effort", settings.effort);

      if (settings.model) {
        args.push("--model", settings.model);
      }
      if (settings.appendSystemPrompt) {
        args.push("--append-system-prompt", settings.appendSystemPrompt);
      }
      if (existingSessionId) {
        args.push("--resume", existingSessionId);
      }

      const proc = spawn(settings.command, args, {
        cwd: project.path,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });

      let stdout = "";
      let stderr = "";

      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      proc.on("error", (error) => {
        reject(new Error(`无法启动 Claude Code: ${error.message}`));
      });

      proc.on("close", (code) => {
        const cleanStdout = stripAnsi(stdout.trim());
        const cleanStderr = stripAnsi(stderr.trim());

        try {
          const parsed = cleanStdout ? JSON.parse(cleanStdout) : {};
          const sessionId = String(parsed.session_id || existingSessionId || "").trim();
          if (sessionId) {
            onSessionId(sessionId);
          }
          if (parsed.is_error || parsed.subtype === "error") {
            reject(new Error(parsed.result || cleanStderr || `Claude Code 退出码 ${code}`));
            return;
          }

          resolve({
            sessionId: sessionId || existingSessionId || "claude-session",
            finalResponse: String(parsed.result || "").trim() || cleanStderr || "任务已完成，但 Claude 没有返回文本。",
            changedFiles: [],
            commands: [],
          });
        } catch {
          if (code !== 0) {
            this.logger.warn({ code, stderr: cleanStderr }, "Claude Code returned non-zero exit code");
          }

          if (existingSessionId) {
            onSessionId(existingSessionId);
          }

          resolve({
            sessionId: existingSessionId || "claude-session",
            finalResponse: cleanStdout || cleanStderr || `Claude Code 退出码 ${code}`,
            changedFiles: [],
            commands: [],
          });
        }
      });
    });
  }
}
