import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { StateStore } from "../src/state-store.js";
import { TaskOrchestrator } from "../src/task-orchestrator.js";
import type { ChannelAdapter, IncomingMessage, LoadedConfig, ProviderAdapter } from "../src/types.js";

function createConfig(rootDir: string, dbPath: string): LoadedConfig {
  const project = {
    key: "learn",
    label: "Learn",
    path: "C:/Users/Administrator/Desktop/Learn",
    sandboxMode: "danger-full-access" as const,
    skipGitRepoCheck: true,
    additionalDirectories: [],
  };

  return {
    rootDir,
    files: {
      envPath: path.join(rootDir, ".env"),
      projectsConfigPath: path.join(rootDir, "config", "projects.json"),
    },
    service: {
      port: 38200,
      logLevel: "info",
      dataDir: path.join(rootDir, "data"),
      dbPath,
      maxConcurrentTasks: 2,
      maxMessageChars: 2000,
      deleteAudioAfterTranscription: true,
      retainDownloadedMediaHours: 24,
      retainProcessedEventDays: 7,
    },
    channels: {
      feishu: {
        enabled: false,
        mode: "ws",
        appId: "",
        appSecret: "",
        groupRequireMention: false,
        allowedChatIds: new Set<string>(),
        allowedOpenIds: new Set<string>(),
        replyInThread: false,
        ackTemplate: "",
        progressTemplate: "",
        progressIntervalSeconds: 45,
        voiceInputEnabled: false,
        attachmentsEnabled: false,
      },
      wechat: {
        enabled: true,
        botToken: "token",
        baseUrl: "https://ilinkai.weixin.qq.com",
        cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
        wechatUin: "uin",
        allowedUserIds: new Set<string>(),
        ackTemplate: "已收到，正在项目 {project} 中处理。",
        progressTemplate: "还在处理中：{task}",
        progressIntervalSeconds: 1,
        attachmentsEnabled: false,
        voiceInputEnabled: true,
        replyMediaEnabled: true,
      },
    },
    providers: {
      defaultProvider: "codex",
      codex: {
        sandboxMode: "danger-full-access",
        approvalPolicy: "never",
        reasoningEffort: "high",
        webSearchMode: "live",
        networkAccessEnabled: true,
        resumeMissingThreadMode: "restart",
      },
      claude: {
        enabled: false,
        command: "claude",
        effort: "high",
        permissionMode: "bypassPermissions",
        maxTurns: 30,
      },
    },
    projects: {
      defaultProjectKey: project.key,
      list: [project],
      byKey: new Map([[project.key, project]]),
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for condition");
}

test("wechat sends progress messages for long-running tasks", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat2codex-orchestrator-"));
  const dbPath = path.join(rootDir, "data", "app.db");
  const store = new StateStore(dbPath);
  const replies: string[] = [];

  const channel: ChannelAdapter = {
    id: "wechat",
    capabilities: {
      canUpdateMessages: false,
      supportsVoiceInput: true,
      supportsAttachments: true,
    },
    async start() {},
    close() {},
    async replyText(_task, text) {
      replies.push(text);
      return { channel: "wechat" };
    },
    async updateText() {
      throw new Error("updateText should not be used for WeChat progress messages");
    },
  };

  const provider: ProviderAdapter = {
    key: "codex",
    displayName: "Codex",
    async isAvailable() {
      return true;
    },
    async runTask({ onSessionId }) {
      onSessionId("session-1");
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return {
        sessionId: "session-1",
        finalResponse: "done",
        changedFiles: [],
        commands: [],
      };
    },
  };

  const orchestrator = new TaskOrchestrator(
    createConfig(rootDir, dbPath),
    store,
    [channel],
    new Map([["codex", provider]]),
    { info() {}, warn() {}, error() {}, debug() {}, level: "info" } as never,
  );

  const message: IncomingMessage = {
    channel: "wechat",
    eventKey: "wechat:event-1",
    taskId: "task-1",
    chatKey: "wechat:direct:user-1",
    chatId: "user-1",
    chatType: "direct",
    senderId: "user-1",
    senderType: "user",
    senderName: "user-1",
    messageId: "message-1",
    messageType: "text",
    text: "请帮我看看当前项目里有多少个文件",
    rawText: "请帮我看看当前项目里有多少个文件",
    normalizedPrompt: "请帮我看看当前项目里有多少个文件",
    mentions: [],
    isBotMentioned: false,
    actionable: true,
    inputSource: "text",
    attachments: [],
    contextToken: "ctx-1",
  };

  try {
    orchestrator.acceptMessage(message);

    await waitFor(() => replies.some((item) => item.includes("还在处理中")), 3000);
    await waitFor(() => replies.some((item) => item.includes("done")), 3000);

    assert.ok(replies.some((item) => item.includes("已收到")));
    assert.ok(replies.some((item) => item.includes("还在处理中")));
    assert.ok(replies.some((item) => item.includes("done")));
  } finally {
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("deleted tasks do not send final replies after history is cleared", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat2codex-orchestrator-delete-"));
  const dbPath = path.join(rootDir, "data", "app.db");
  const store = new StateStore(dbPath);
  const replies: string[] = [];
  const config = createConfig(rootDir, dbPath);
  config.channels.wechat.progressIntervalSeconds = 0;

  const channel: ChannelAdapter = {
    id: "wechat",
    capabilities: {
      canUpdateMessages: false,
      supportsVoiceInput: true,
      supportsAttachments: true,
    },
    async start() {},
    close() {},
    async replyText(_task, text) {
      replies.push(text);
      return { channel: "wechat" };
    },
    async updateText() {
      throw new Error("updateText should not be used in this test");
    },
  };

  const provider: ProviderAdapter = {
    key: "codex",
    displayName: "Codex",
    async isAvailable() {
      return true;
    },
    async runTask({ onSessionId }) {
      onSessionId("session-2");
      await new Promise((resolve) => setTimeout(resolve, 250));
      return {
        sessionId: "session-2",
        finalResponse: "should-not-be-sent",
        changedFiles: [],
        commands: [],
      };
    },
  };

  const orchestrator = new TaskOrchestrator(
    config,
    store,
    [channel],
    new Map([["codex", provider]]),
    { info() {}, warn() {}, error() {}, debug() {}, level: "info" } as never,
  );

  const message: IncomingMessage = {
    channel: "wechat",
    eventKey: "wechat:event-delete",
    taskId: "task-delete",
    chatKey: "wechat:direct:user-delete",
    chatId: "user-delete",
    chatType: "direct",
    senderId: "user-delete",
    senderType: "user",
    senderName: "user-delete",
    messageId: "message-delete",
    messageType: "text",
    text: "请帮我检查一下",
    rawText: "请帮我检查一下",
    normalizedPrompt: "请帮我检查一下",
    mentions: [],
    isBotMentioned: false,
    actionable: true,
    inputSource: "text",
    attachments: [],
    contextToken: "ctx-delete",
  };

  try {
    orchestrator.acceptMessage(message);

    await waitFor(() => replies.length >= 1, 1000);
    store.purgeAllHistory();
    await new Promise((resolve) => setTimeout(resolve, 500));

    assert.equal(replies.length, 1);
    assert.ok(replies.every((item) => !item.includes("should-not-be-sent")));
  } finally {
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("deleted command tasks stop sending remaining chunks after history is cleared", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat2codex-orchestrator-command-delete-"));
  const dbPath = path.join(rootDir, "data", "app.db");
  const store = new StateStore(dbPath);
  const replies: string[] = [];
  const config = createConfig(rootDir, dbPath);
  config.service.maxMessageChars = 30;
  config.channels.wechat.progressIntervalSeconds = 0;

  const channel: ChannelAdapter = {
    id: "wechat",
    capabilities: {
      canUpdateMessages: false,
      supportsVoiceInput: true,
      supportsAttachments: true,
    },
    async start() {},
    close() {},
    async replyText(_task, text) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      replies.push(text);
      return { channel: "wechat" };
    },
    async updateText() {
      throw new Error("updateText should not be used in this test");
    },
  };

  const provider: ProviderAdapter = {
    key: "codex",
    displayName: "Codex",
    async isAvailable() {
      return true;
    },
    async runTask() {
      throw new Error("provider should not run for command tasks");
    },
  };

  const orchestrator = new TaskOrchestrator(
    config,
    store,
    [channel],
    new Map([["codex", provider]]),
    { info() {}, warn() {}, error() {}, debug() {}, level: "info" } as never,
  );

  const message: IncomingMessage = {
    channel: "wechat",
    eventKey: "wechat:event-command-delete",
    taskId: "task-command-delete",
    chatKey: "wechat:direct:user-command-delete",
    chatId: "user-command-delete",
    chatType: "direct",
    senderId: "user-command-delete",
    senderType: "user",
    senderName: "user-command-delete",
    messageId: "message-command-delete",
    messageType: "text",
    text: "/help",
    rawText: "/help",
    normalizedPrompt: "/help",
    mentions: [],
    isBotMentioned: false,
    actionable: true,
    inputSource: "text",
    attachments: [],
    contextToken: "ctx-command-delete",
  };

  try {
    orchestrator.acceptMessage(message);

    await new Promise((resolve) => setTimeout(resolve, 10));
    store.purgeAllHistory();
    await new Promise((resolve) => setTimeout(resolve, 400));

    assert.equal(replies.length, 1);
    assert.ok(!replies[0]?.includes("/ping"));
  } finally {
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
