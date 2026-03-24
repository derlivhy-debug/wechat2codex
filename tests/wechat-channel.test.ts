import test from "node:test";
import assert from "node:assert/strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WeChatChannel, getWechatApiError } from "../src/channels/wechat-channel.js";
import type { LoadedConfig, StoredTask } from "../src/types.js";

function createConfig(): LoadedConfig {
  return {
    rootDir: "E:/Wechat2Codex",
    files: {
      envPath: "E:/Wechat2Codex/.env",
      projectsConfigPath: "E:/Wechat2Codex/config/projects.json",
    },
    service: {
      port: 38200,
      logLevel: "info",
      dataDir: "E:/Wechat2Codex/data",
      dbPath: "E:/Wechat2Codex/data/wechat2codex.db",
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
        allowedUserIds: new Set<string>(),
        ackTemplate: "已收到，正在项目 {project} 中处理。",
        progressTemplate: "还在处理中：{task}",
        progressIntervalSeconds: 45,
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
        reasoningEffort: "medium",
        webSearchMode: "cached",
        networkAccessEnabled: true,
        resumeMissingThreadMode: "restart",
      },
      claude: {
        enabled: false,
        command: "claude",
        effort: "medium",
        permissionMode: "default",
        maxTurns: 10,
      },
    },
    projects: {
      defaultProjectKey: "learn",
      list: [],
      byKey: new Map(),
    },
  } as LoadedConfig;
}

function createTask(): StoredTask {
  return {
    id: "task-1",
    eventKey: "wechat:1",
    conversationId: "conv-1",
    channel: "wechat",
    chatKey: "wechat:direct:user-1",
    chatId: "user-1",
    chatType: "direct",
    senderId: "user-1",
    senderType: "user",
    messageId: "1",
    contextToken: "ctx-token",
    userText: "/ping",
    rawText: "/ping",
    normalizedPrompt: "/ping",
    messageType: "text",
    inputSource: "text",
    attachments: [],
    status: "running",
    createdAt: new Date().toISOString(),
  } as StoredTask;
}

test("getWechatApiError recognizes errcode failures", () => {
  const error = getWechatApiError("WeChat sendmessage", {
    errcode: -14,
    errmsg: "session timeout",
  });

  assert.ok(error);
  assert.equal(error?.code, -14);
  assert.match(error?.message ?? "", /session timeout/i);
});

test("replyText rejects on session timeout and marks channel unready", async () => {
  const states: Array<{ ready: boolean; message: string }> = [];
  const channel = new WeChatChannel(createConfig(), { warn() {}, info() {}, error() {}, level: "info" } as never, (state) => {
    states.push({ ready: state.ready, message: state.message });
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    return new Response(JSON.stringify({ errcode: -14, errmsg: "session timeout" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    await assert.rejects(() => channel.replyText(createTask(), "ping"), /session timeout/i);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.ok(states.some((state) => state.ready === false && /会话已过期/.test(state.message)));
});

test("transcribed wechat voice deletes original audio attachment when configured", () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat2codex-voice-cleanup-"));
  const audioPath = path.join(rootDir, "voice.amr");
  fs.writeFileSync(audioPath, "voice");

  const channel = new WeChatChannel(createConfig(), { warn() {}, info() {}, error() {}, level: "info" } as never, () => {});
  const attachments = [
    {
      id: "audio-1",
      kind: "audio" as const,
      path: audioPath,
      fileName: "voice.amr",
      mimeType: "audio/amr",
      source: "wechat" as const,
    },
    {
      id: "image-1",
      kind: "image" as const,
      path: path.join(rootDir, "image.png"),
      fileName: "image.png",
      mimeType: "image/png",
      source: "wechat" as const,
    },
  ];

  try {
    const cleaned = (channel as any).removeTranscribedVoiceAttachments(attachments, true);
    assert.equal(cleaned.length, 1);
    assert.equal(cleaned[0]?.kind, "image");
    assert.equal(fs.existsSync(audioPath), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
