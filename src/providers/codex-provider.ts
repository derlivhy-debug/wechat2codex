import { Codex, type ItemCompletedEvent, type ThreadEvent } from "@openai/codex-sdk";
import type { Logger } from "pino";

import type { LoadedConfig, ProviderAdapter, ProviderRunParams, ProviderRunSummary } from "../types.js";

function looksLikeMissingSession(error: unknown): boolean {
  const text = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return text.includes("resume") || text.includes("session") || text.includes("not found") || text.includes("no such file");
}

export class CodexProvider implements ProviderAdapter {
  readonly key = "codex" as const;
  readonly displayName = "Codex";

  constructor(
    private readonly config: LoadedConfig,
    private readonly logger: Logger,
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async runTask(params: ProviderRunParams): Promise<ProviderRunSummary> {
    const { project, existingSessionId, onSessionId, prompt } = params;
    const codex = new Codex({
      apiKey: this.config.providers.codex.apiKey,
      baseUrl: this.config.providers.codex.baseUrl,
    });

    const threadOptions = {
      model: this.config.providers.codex.model,
      sandboxMode: project.sandboxMode ?? this.config.providers.codex.sandboxMode,
      workingDirectory: project.path,
      skipGitRepoCheck: project.skipGitRepoCheck,
      additionalDirectories: project.additionalDirectories,
      modelReasoningEffort: this.config.providers.codex.reasoningEffort,
      networkAccessEnabled: this.config.providers.codex.networkAccessEnabled,
      webSearchMode: this.config.providers.codex.webSearchMode,
      approvalPolicy: this.config.providers.codex.approvalPolicy,
    } as const;

    try {
      if (existingSessionId) {
        const thread = codex.resumeThread(existingSessionId, threadOptions);
        return await this.consumeThread(thread, prompt, onSessionId);
      }
    } catch (error) {
      if (
        this.config.providers.codex.resumeMissingThreadMode === "restart" &&
        looksLikeMissingSession(error)
      ) {
        this.logger.warn(
          { error, sessionId: existingSessionId, project: project.key },
          "Stored Codex session could not be resumed; starting a new one",
        );
      } else {
        throw error;
      }
    }

    const freshThread = codex.startThread(threadOptions);
    return await this.consumeThread(freshThread, prompt, onSessionId);
  }

  private async consumeThread(
    thread: ReturnType<Codex["startThread"]>,
    prompt: string,
    onSessionId: (sessionId: string) => void,
  ): Promise<ProviderRunSummary> {
    const { events } = await thread.runStreamed(prompt);
    const changedFiles = new Set<string>();
    const commands = new Set<string>();
    let finalResponse = "";

    for await (const event of events) {
      this.captureThread(event, onSessionId);

      if (event.type === "item.completed") {
        this.captureItem(event, changedFiles, commands, (text) => {
          finalResponse = text;
        });
      }
    }

    if (!thread.id) {
      throw new Error("Codex finished without exposing a thread id.");
    }

    return {
      sessionId: thread.id,
      finalResponse: finalResponse.trim() || "任务已完成，但 Codex 没有返回可直接展示的文本。",
      changedFiles: [...changedFiles],
      commands: [...commands],
    };
  }

  private captureThread(event: ThreadEvent, onSessionId: (sessionId: string) => void): void {
    if (event.type === "thread.started") {
      onSessionId(event.thread_id);
    }

    if (event.type === "turn.failed") {
      throw new Error(event.error.message);
    }

    if (event.type === "error") {
      throw new Error(event.message);
    }
  }

  private captureItem(
    event: ItemCompletedEvent,
    changedFiles: Set<string>,
    commands: Set<string>,
    setFinalResponse: (value: string) => void,
  ): void {
    const item = event.item;

    if (item.type === "agent_message") {
      setFinalResponse(item.text);
      return;
    }

    if (item.type === "command_execution") {
      commands.add(item.command);
      return;
    }

    if (item.type === "file_change") {
      for (const change of item.changes) {
        changedFiles.add(change.path);
      }
    }
  }
}
