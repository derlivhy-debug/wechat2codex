import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import { StateStore } from "../src/state-store.js";
import type { IncomingMessage, MessageAttachment } from "../src/types.js";

function createAttachment(rootDir: string, fileName: string): MessageAttachment {
  const attachmentPath = path.join(rootDir, fileName);
  fs.writeFileSync(attachmentPath, fileName);
  return {
    id: `attachment-${fileName}`,
    kind: "file",
    path: attachmentPath,
    fileName,
    mimeType: "application/octet-stream",
    source: "wechat",
  };
}

function createMessage(chatKey: string, chatId: string, attachment: MessageAttachment): IncomingMessage {
  return {
    channel: "wechat",
    eventKey: `event:${chatKey}:${attachment.id}`,
    taskId: `task:${attachment.id}`,
    chatKey,
    chatId,
    chatType: "direct",
    senderId: chatId,
    senderType: "user",
    senderName: chatId,
    messageId: `message:${attachment.id}`,
    messageType: "file",
    text: "",
    rawText: "",
    normalizedPrompt: attachment.path,
    mentions: [],
    isBotMentioned: false,
    actionable: true,
    inputSource: "file",
    attachments: [attachment],
  };
}

function createStore() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat2codex-state-store-"));
  const dbPath = path.join(rootDir, "data", "app.db");
  return {
    rootDir,
    dbPath,
    store: new StateStore(dbPath),
  };
}

test("purgeAttachments removes attachment files from disk", () => {
  const { rootDir, store } = createStore();
  const attachment = createAttachment(rootDir, "attachment-cache.bin");

  try {
    store.registerIncomingMessage(createMessage("wechat:direct:user-1", "user-1", attachment), {
      providerKey: "codex",
    });

    assert.equal(fs.existsSync(attachment.path), true);
    assert.equal(store.getStorageSummary().attachments, 1);

    store.purgeAttachments();

    assert.equal(fs.existsSync(attachment.path), false);
    assert.equal(store.getStorageSummary().attachments, 0);
  } finally {
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("purgeConversation removes files for that conversation", () => {
  const { rootDir, store } = createStore();
  const attachment = createAttachment(rootDir, "conversation.bin");

  try {
    const result = store.registerIncomingMessage(createMessage("wechat:direct:user-2", "user-2", attachment), {
      providerKey: "codex",
    });
    const conversationId = result.task?.conversationId;

    assert.ok(conversationId);
    assert.equal(fs.existsSync(attachment.path), true);

    store.purgeConversation(conversationId!);

    assert.equal(fs.existsSync(attachment.path), false);
    assert.equal(store.getStorageSummary().attachments, 0);
  } finally {
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("purgeAllHistory removes attachment files before clearing tables", () => {
  const { rootDir, store } = createStore();
  const attachment = createAttachment(rootDir, "all-history.bin");
  const message = createMessage("wechat:direct:user-3", "user-3", attachment);

  try {
    store.registerIncomingMessage(message, {
      providerKey: "codex",
    });

    assert.equal(fs.existsSync(attachment.path), true);
    assert.equal(store.getStorageSummary().attachments, 1);

    store.purgeAllHistory();

    assert.equal(fs.existsSync(attachment.path), false);
    assert.deepEqual(store.getStorageSummary(), {
      tasks: 0,
      conversations: 0,
      routes: 0,
      providerSessions: 0,
      attachments: 0,
    });

    const duplicate = store.registerIncomingMessage(message, {
      providerKey: "codex",
    });
    assert.equal(duplicate.duplicate, true);
  } finally {
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("processed event fingerprints can expire after retention window", () => {
  const { rootDir, dbPath, store } = createStore();
  const attachment = createAttachment(rootDir, "retention.bin");
  const message = createMessage("wechat:direct:user-4", "user-4", attachment);

  try {
    store.registerIncomingMessage(message, {
      providerKey: "codex",
    });

    store.purgeAllHistory();

    const db = new Database(dbPath);
    db.prepare(`UPDATE processed_events SET received_at = ? WHERE event_key = ?`).run(
      new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      message.eventKey,
    );
    db.close();

    assert.equal(store.purgeProcessedEventsOlderThan(7), 1);

    const replay = store.registerIncomingMessage(message, {
      providerKey: "codex",
    });
    assert.equal(replay.duplicate, false);
  } finally {
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
