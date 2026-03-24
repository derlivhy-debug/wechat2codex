import type { Logger } from "pino";

import { CommandService } from "./command-service.js";
import type {
  ChannelAdapter,
  ChannelId,
  ChannelReplyReceipt,
  IncomingMessage,
  LoadedConfig,
  LoadedProject,
  ProviderAdapter,
  ProviderId,
  StoredTask,
} from "./types.js";
import { StateStore } from "./state-store.js";
import { buildProviderPrompt, chunkText, fillTemplate, shorten } from "./utils.js";

class Semaphore {
  private running = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async use<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.running < this.limit) {
      this.running += 1;
      return;
    }

    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.running += 1;
  }

  private release(): void {
    this.running -= 1;
    const next = this.queue.shift();
    next?.();
  }
}

class KeyedSerialExecutor {
  private readonly tails = new Map<string, Promise<void>>();

  schedule(key: string, fn: () => Promise<void>): void {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        if (this.tails.get(key) === next) {
          this.tails.delete(key);
        }
      });

    this.tails.set(key, next);
  }
}

type RuntimeChannelState = {
  id: ChannelId;
  enabled: boolean;
  ready: boolean;
  message: string;
};

function makeProviderUnavailableMessage(providerKey: ProviderId): string {
  return `当前 Provider 不可用：${providerKey}。请先检查本机 CLI 或前端配置。`;
}

export class TaskOrchestrator {
  private readonly semaphore: Semaphore;
  private readonly serial = new KeyedSerialExecutor();
  private readonly commands: CommandService;
  private readonly channelMap: Map<ChannelId, ChannelAdapter>;

  constructor(
    private readonly config: LoadedConfig,
    private readonly store: StateStore,
    channels: ChannelAdapter[],
    private readonly providers: Map<ProviderId, ProviderAdapter>,
    private readonly logger: Logger,
  ) {
    this.semaphore = new Semaphore(config.service.maxConcurrentTasks);
    this.commands = new CommandService(config, store);
    this.channelMap = new Map(channels.map((channel) => [channel.id, channel]));
  }

  requeuePersistedTasks(): void {
    for (const task of this.store.listQueuedTasks()) {
      this.scheduleTask(task.chatKey, task.id);
    }
  }

  acceptMessage(message: IncomingMessage): void {
    this.store.maybePurgeProcessedEvents(this.config.service.retainProcessedEventDays);

    if (!message.actionable) {
      this.logger.debug(
        { channel: message.channel, eventKey: message.eventKey, reason: message.actionableReason },
        "Ignoring non-actionable message",
      );
      return;
    }

    const conversation = this.store.getCurrentConversation(message.chatKey);
    const accepted = this.store.registerIncomingMessage(message, {
      projectKey: conversation?.projectKey ?? this.config.projects.defaultProjectKey,
      providerKey: conversation?.providerKey ?? this.config.providers.defaultProvider,
    });

    if (accepted.duplicate || !accepted.task) {
      this.logger.debug({ channel: message.channel, eventKey: message.eventKey }, "Skipping duplicate incoming event");
      return;
    }

    this.scheduleTask(accepted.task.chatKey, accepted.task.id);
  }

  getChannelRuntimeStates(): RuntimeChannelState[] {
    return [
      this.describeFeishuState(),
      this.describeWeChatState(),
    ];
  }

  private scheduleTask(chatKey: string, taskId: string): void {
    this.serial.schedule(chatKey, async () => {
      await this.semaphore.use(async () => {
        await this.processTask(taskId);
      });
    });
  }

  private async processTask(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task || task.status !== "queued") {
      return;
    }

    const channel = this.channelMap.get(task.channel);
    if (!channel) {
      const message = `未找到渠道适配器：${task.channel}`;
      this.store.failTask(task.id, message);
      this.logger.error({ taskId: task.id, channel: task.channel }, "Channel adapter was not registered");
      return;
    }

    const commandResponse = this.commands.handle(task);
    if (commandResponse !== undefined) {
      const commandChunks = chunkText(commandResponse, this.config.service.maxMessageChars);

      for (const chunk of commandChunks) {
        const liveTask = this.store.getTask(task.id);
        if (!liveTask) {
          this.logger.info({ taskId: task.id, channel: task.channel }, "Skipping command reply for deleted task");
          return;
        }

        await channel.replyText(task, chunk);
      }

      const liveTask = this.store.getTask(task.id);
      if (!liveTask) {
        this.logger.info({ taskId: task.id, channel: task.channel }, "Skipping command completion for deleted task");
        return;
      }

      this.store.completeTask(task.id, shorten(commandResponse, 240));
      return;
    }

    if (!this.isAuthorized(task)) {
      const denial = "当前会话或用户不在允许名单中，已拒绝处理。";
      await channel.replyText(task, denial);
      this.store.ignoreTask(task.id, denial);
      return;
    }

    const project = this.resolveProject(task);
    if (!project) {
      const noProject = ["当前没有可用项目。", "先发送 /projects 查看列表，再用 /use <project> 进入项目。"].join("\n");
      await channel.replyText(task, noProject);
      this.store.ignoreTask(task.id, noProject);
      return;
    }

    const providerKey = task.providerKey ?? this.config.providers.defaultProvider;
    const provider = this.providers.get(providerKey);
    if (!provider) {
      const missingProvider = makeProviderUnavailableMessage(providerKey);
      await channel.replyText(task, missingProvider);
      this.store.ignoreTask(task.id, missingProvider);
      return;
    }

    const available = await provider.isAvailable().catch((error: unknown) => {
      this.logger.warn({ error, provider: providerKey }, "Provider availability check failed");
      return false;
    });
    if (!available) {
      const unavailable = makeProviderUnavailableMessage(providerKey);
      await channel.replyText(task, unavailable);
      this.store.ignoreTask(task.id, unavailable);
      return;
    }

    this.store.setTaskRoute(task.id, project.key, providerKey);
    this.store.markTaskRunning(task.id, project.key, providerKey);

    const ackTemplate = this.getAckTemplate(task.channel);
    const progressTemplate = this.getProgressTemplate(task.channel);
    const progressIntervalSeconds = this.getProgressInterval(task.channel);
    const providerPrompt = buildProviderPrompt(task);

    let receipt: ChannelReplyReceipt | undefined;
    let progressTimer: NodeJS.Timeout | undefined;
    let progressInFlight = false;

    try {
      receipt = await channel.replyText(
        task,
        fillTemplate(ackTemplate, {
          project: project.key,
          provider: provider.displayName,
          task: shorten(task.userText || task.rawText || "处理中", 60),
        }),
      );

      this.store.setAckMessageId(task.id, receipt?.messageId);

      if (progressIntervalSeconds > 0) {
        const progressReceipt = receipt;
        progressTimer = setInterval(() => {
          const liveTask = this.store.getTask(task.id);
          if (!liveTask || liveTask.status !== "running") {
            if (progressTimer) {
              clearInterval(progressTimer);
            }
            return;
          }

          if (progressInFlight) {
            return;
          }

          progressInFlight = true;
          const progressText = fillTemplate(progressTemplate, {
            project: project.key,
            provider: provider.displayName,
            task: shorten(task.userText || task.rawText || "处理中", 60),
          });

          const progressPromise =
            progressReceipt && channel.capabilities.canUpdateMessages
              ? channel.updateText(task, progressReceipt, progressText)
              : channel.replyText(task, progressText).then(() => undefined);

          void progressPromise
            .catch((error: unknown) => {
              this.logger.warn({ error, taskId: task.id, channel: task.channel }, "Failed to send progress update");
            })
            .finally(() => {
              progressInFlight = false;
            });
        }, progressIntervalSeconds * 1000);
      }

      const result = await provider.runTask({
        task,
        prompt: providerPrompt,
        project,
        providerKey,
        existingSessionId: this.store.getProviderSessionId(task.conversationId, project.key, providerKey),
        onSessionId: (sessionId) => {
          this.store.saveProviderSessionId(task.conversationId, project.key, providerKey, sessionId);
        },
      });

      if (progressTimer) {
        clearInterval(progressTimer);
      }

      const liveTask = this.store.getTask(task.id);
      if (!liveTask) {
        this.logger.info({ taskId: task.id, channel: task.channel }, "Skipping final reply for deleted task");
        return;
      }

      this.logger.info(
        {
          taskId: task.id,
          channel: task.channel,
          project: project.key,
          provider: provider.key,
          changedFiles: result.changedFiles,
          commands: result.commands,
        },
        "Task completed with execution summary",
      );

      const finalText = this.buildFinalText(project, provider, result.finalResponse, result.changedFiles, result.commands);
      await this.deliverFinal(task, channel, receipt, finalText);
      this.store.completeTask(task.id, shorten(result.finalResponse, 240));
    } catch (error) {
      if (progressTimer) {
        clearInterval(progressTimer);
      }

      const liveTask = this.store.getTask(task.id);
      if (!liveTask) {
        this.logger.info({ taskId: task.id, channel: task.channel }, "Skipping error reply for deleted task");
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      const failure = `处理失败：${message}`;

      try {
        if (receipt && channel.capabilities.canUpdateMessages) {
          await channel.updateText(task, receipt, failure);
        } else {
          await channel.replyText(task, failure);
        }
      } catch (sendError) {
        this.logger.error({ error: sendError, taskId: task.id, channel: task.channel }, "Failed to send error back");
      }

      this.store.failTask(task.id, message);
    }
  }

  private async deliverFinal(
    task: StoredTask,
    channel: ChannelAdapter,
    receipt: ChannelReplyReceipt | undefined,
    finalText: string,
  ): Promise<void> {
    const chunks = chunkText(finalText, this.config.service.maxMessageChars);

    if (receipt && channel.capabilities.canUpdateMessages && chunks.length > 0) {
      const [firstChunk, ...rest] = chunks;
      await channel.updateText(task, receipt, firstChunk ?? "");
      for (const chunk of rest) {
        await channel.replyText(task, chunk);
      }
      return;
    }

    for (const chunk of chunks) {
      await channel.replyText(task, chunk);
    }
  }

  private buildFinalText(
    project: LoadedProject,
    provider: ProviderAdapter,
    response: string,
    changedFiles: string[],
    commands: string[],
  ): string {
    const sections = [response.trim() || "任务已完成，但没有返回可展示的文本。"];
    const footer = [`项目：${project.key}`, `Provider：${provider.displayName}`];

    if (changedFiles.length > 0) {
      footer.push(`改动文件：${changedFiles.slice(0, 12).join(", ")}`);
    }

    if (commands.length > 0) {
      footer.push(`执行命令：${commands.length} 条`);
    }

    sections.push("", footer.join("\n"));
    return sections.join("\n").trim();
  }

  private resolveProject(task: StoredTask): LoadedProject | undefined {
    const projectKey = task.projectKey ?? this.config.projects.defaultProjectKey;
    return projectKey ? this.config.projects.byKey.get(projectKey) : undefined;
  }

  private getAckTemplate(channel: ChannelId): string {
    switch (channel) {
      case "wechat":
        return this.config.channels.wechat.ackTemplate;
      case "feishu":
      default:
        return this.config.channels.feishu.ackTemplate;
    }
  }

  private getProgressTemplate(channel: ChannelId): string {
    switch (channel) {
      case "wechat":
        return this.config.channels.wechat.progressTemplate;
      case "feishu":
      default:
        return this.config.channels.feishu.progressTemplate;
    }
  }

  private getProgressInterval(channel: ChannelId): number {
    switch (channel) {
      case "wechat":
        return this.config.channels.wechat.progressIntervalSeconds;
      case "feishu":
      default:
        return this.config.channels.feishu.progressIntervalSeconds;
    }
  }

  private isAuthorized(task: StoredTask): boolean {
    if (task.channel === "feishu") {
      if (this.config.channels.feishu.allowedChatIds.size > 0 && !this.config.channels.feishu.allowedChatIds.has(task.chatId)) {
        return false;
      }
      if (this.config.channels.feishu.allowedOpenIds.size > 0) {
        return Boolean(task.senderId && this.config.channels.feishu.allowedOpenIds.has(task.senderId));
      }
      return true;
    }

    if (this.config.channels.wechat.allowedUserIds.size > 0 && task.senderId) {
      return this.config.channels.wechat.allowedUserIds.has(task.senderId);
    }

    return this.config.channels.wechat.allowedUserIds.size === 0;
  }

  private describeFeishuState(): RuntimeChannelState {
    if (!this.config.channels.feishu.enabled) {
      return {
        id: "feishu",
        enabled: false,
        ready: false,
        message: "已禁用。",
      };
    }

    if (!this.config.channels.feishu.appId || !this.config.channels.feishu.appSecret) {
      return {
        id: "feishu",
        enabled: true,
        ready: false,
        message: "缺少 App ID 或 App Secret。",
      };
    }

    if (
      this.config.channels.feishu.mode === "webhook" &&
      (!this.config.channels.feishu.verificationToken || !this.config.channels.feishu.encryptKey)
    ) {
      return {
        id: "feishu",
        enabled: true,
        ready: false,
        message: "Webhook 模式缺少 Verification Token 或 Encrypt Key。",
      };
    }

    return {
      id: "feishu",
      enabled: true,
      ready: true,
      message: this.config.channels.feishu.mode === "ws" ? "长连接已配置。" : "Webhook 已配置。",
    };
  }

  private describeWeChatState(): RuntimeChannelState {
    if (!this.config.channels.wechat.enabled) {
      return {
        id: "wechat",
        enabled: false,
        ready: false,
        message: "已禁用。",
      };
    }

    if (!this.config.channels.wechat.botToken || !this.config.channels.wechat.baseUrl) {
      return {
        id: "wechat",
        enabled: true,
        ready: false,
        message: "缺少 Bot Token 或 Base URL。",
      };
    }

    return {
      id: "wechat",
      enabled: true,
      ready: true,
      message: "iLink 轮询已配置。",
    };
  }
}
