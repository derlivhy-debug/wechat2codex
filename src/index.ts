import process from "node:process";

import type { Logger } from "pino";

import { AdminService } from "./admin-service.js";
import { createChannels } from "./channels/index.js";
import { FeishuChannel } from "./channels/feishu-channel.js";
import { loadConfig } from "./config.js";
import { startHttpServer } from "./http-server.js";
import { createLogger } from "./logger.js";
import { createProviderMap } from "./providers/index.js";
import { StateStore } from "./state-store.js";
import { TaskOrchestrator } from "./task-orchestrator.js";
import type { AdminBridgeState, ChannelAdapter, ChannelRuntimeState } from "./types.js";

function describeChannelState(config: ReturnType<typeof loadConfig>, channelId: "feishu" | "wechat", error?: unknown) {
  if (channelId === "feishu") {
    if (!config.channels.feishu.enabled) {
      return {
        id: "feishu" as const,
        enabled: false,
        ready: false,
        message: "已禁用。",
      };
    }
    if (error) {
      return {
        id: "feishu" as const,
        enabled: true,
        ready: false,
        message: error instanceof Error ? error.message : "启动失败",
      };
    }
    if (!config.channels.feishu.appId || !config.channels.feishu.appSecret) {
      return {
        id: "feishu" as const,
        enabled: true,
        ready: false,
        message: "缺少 App ID 或 App Secret。",
      };
    }
    if (
      config.channels.feishu.mode === "webhook" &&
      (!config.channels.feishu.verificationToken || !config.channels.feishu.encryptKey)
    ) {
      return {
        id: "feishu" as const,
        enabled: true,
        ready: false,
        message: "Webhook 模式缺少 Verification Token 或 Encrypt Key。",
      };
    }

    return {
      id: "feishu" as const,
      enabled: true,
      ready: true,
      message: config.channels.feishu.mode === "ws" ? "飞书长连接已启动。" : "飞书 Webhook 已待命。",
    };
  }

  if (!config.channels.wechat.enabled) {
    return {
      id: "wechat" as const,
      enabled: false,
      ready: false,
      message: "已禁用。",
    };
  }
  if (error) {
    return {
      id: "wechat" as const,
      enabled: true,
      ready: false,
      message: error instanceof Error ? error.message : "启动失败",
    };
  }
  if (!config.channels.wechat.botToken || !config.channels.wechat.baseUrl) {
    return {
      id: "wechat" as const,
      enabled: true,
      ready: false,
      message: "缺少 Bot Token 或 Base URL。",
    };
  }

  return {
    id: "wechat" as const,
    enabled: true,
    ready: true,
    message: "微信 iLink 轮询已启动。",
  };
}

function installShutdownHandlers(
  logger: Logger,
  channels: ChannelAdapter[],
  store: StateStore,
  server?: { close: (callback: (error?: Error) => void) => void },
): void {
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    logger.info({ signal }, "Shutting down Wechat2Codex");

    for (const channel of channels) {
      try {
        channel.close();
      } catch (error) {
        logger.warn({ error, channel: channel.id }, "Failed to close channel cleanly");
      }
    }

    store.close();

    if (server) {
      server.close(() => {
        process.exit(0);
      });
      return;
    }

    process.exit(0);
  };

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => shutdown(signal));
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.service.logLevel);

  const store = new StateStore(config.service.dbPath);
  const interrupted = store.markRunningTasksInterrupted();
  if (interrupted > 0) {
    logger.warn({ interrupted }, "Marked in-flight tasks as interrupted after startup");
  }
  const purgedProcessedEvents = store.purgeProcessedEventsOlderThan(config.service.retainProcessedEventDays);
  if (purgedProcessedEvents > 0) {
    logger.info(
      { purgedProcessedEvents, retainProcessedEventDays: config.service.retainProcessedEventDays },
      "Purged expired processed event fingerprints on startup",
    );
  }

  const adminService = new AdminService(config, store, logger);
  const runtimeChannels: ChannelRuntimeState[] = [
    describeChannelState(config, "feishu"),
    describeChannelState(config, "wechat"),
  ];
  adminService.setChannelStates(runtimeChannels);

  const channels = createChannels(config, logger, (state) => {
    const index = runtimeChannels.findIndex((item) => item.id === state.id);
    if (index >= 0) {
      runtimeChannels[index] = state;
    } else {
      runtimeChannels.push(state);
    }
    adminService.updateChannelState(state);
  });
  const providers = createProviderMap(config, logger);
  const orchestrator = new TaskOrchestrator(config, store, channels, providers, logger);
  let feishuWebhookHandler:
    | ((req: Parameters<NonNullable<ReturnType<FeishuChannel["getWebhookHandler"]>>>[0], res: Parameters<NonNullable<ReturnType<FeishuChannel["getWebhookHandler"]>>>[1]) => void)
    | undefined;

  for (const channel of channels) {
    try {
      await channel.start((message) => orchestrator.acceptMessage(message));
      const state = describeChannelState(config, channel.id);
      const index = runtimeChannels.findIndex((item) => item.id === channel.id);
      if (index >= 0) {
        runtimeChannels[index] = state;
      } else {
        runtimeChannels.push(state);
      }

      if (channel instanceof FeishuChannel) {
        feishuWebhookHandler = channel.getWebhookHandler();
      }
    } catch (error) {
      logger.error({ error, channel: channel.id }, "Failed to start channel");
      const state = describeChannelState(config, channel.id, error);
      const index = runtimeChannels.findIndex((item) => item.id === channel.id);
      if (index >= 0) {
        runtimeChannels[index] = state;
      } else {
        runtimeChannels.push(state);
      }
    }
  }

  adminService.setChannelStates(runtimeChannels);

  const server = await startHttpServer(config, adminService, logger, {
    feishuWebhookHandler,
  });

  if (runtimeChannels.some((channel) => channel.ready)) {
    orchestrator.requeuePersistedTasks();
  } else {
    logger.warn("No active channels are ready to accept messages yet");
  }

  installShutdownHandlers(logger, channels, store, server);

  logger.info(
    {
      channels: runtimeChannels,
      projects: config.projects.list.map((project) => project.key),
      defaultProject: config.projects.defaultProjectKey,
      defaultProvider: config.providers.defaultProvider,
      port: config.service.port,
      adminUrl: `http://127.0.0.1:${config.service.port}/`,
    },
    "Wechat2Codex is ready",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
