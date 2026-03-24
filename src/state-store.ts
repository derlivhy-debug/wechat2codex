import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import type {
  AdminConversationSummary,
  AdminRouteSummary,
  AdminStorageSummary,
  ChannelId,
  ChatConversation,
  ChatRoute,
  IncomingMessage,
  MessageAttachment,
  ProviderId,
  StoredTask,
  TaskStatus,
  TaskSummary,
} from "./types.js";
import { nowIso } from "./utils.js";

const DEFAULT_CONVERSATION_TITLE = "默认会话";

type ConversationRow = {
  id: string;
  chat_key: string;
  title: string;
  project_key: string | null;
  provider_key: ProviderId;
  created_at: string;
  updated_at: string;
};

type RouteRow = {
  chat_key: string;
  channel: ChannelId;
  chat_id: string;
  chat_type: string;
  current_conversation_id: string | null;
  created_at: string;
  updated_at: string;
};

type TaskRow = {
  id: string;
  event_key: string;
  conversation_id: string;
  channel: ChannelId;
  chat_key: string;
  chat_id: string;
  chat_type: string;
  sender_id: string | null;
  sender_type: string;
  sender_name: string | null;
  message_id: string;
  context_token: string | null;
  user_text: string;
  raw_text: string;
  normalized_prompt: string;
  message_type: string;
  input_source: StoredTask["inputSource"];
  attachments_json: string;
  project_key: string | null;
  provider_key: ProviderId | null;
  status: TaskStatus;
  result_excerpt: string | null;
  error_message: string | null;
  ack_message_id: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
};

export class StateStore {
  private readonly db: Database.Database;
  private lastProcessedEventPurgeAt = 0;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  markRunningTasksInterrupted(): number {
    const now = nowIso();
    const result = this.db
      .prepare(
        `
        UPDATE tasks
        SET status = 'interrupted',
            error_message = COALESCE(error_message, 'Service restarted while the task was running.'),
            completed_at = ?
        WHERE status = 'running'
      `,
      )
      .run(now);
    return result.changes;
  }

  listQueuedTasks(): StoredTask[] {
    const rows = this.db
      .prepare(
        `
        SELECT *
        FROM tasks
        WHERE status = 'queued'
        ORDER BY created_at ASC
      `,
      )
      .all() as TaskRow[];
    return rows.map((row) => this.mapTaskRow(row));
  }

  registerIncomingMessage(
    message: IncomingMessage,
    defaults: { projectKey?: string; providerKey: ProviderId },
  ): { duplicate: boolean; task?: StoredTask } {
    const tx = this.db.transaction((input: IncomingMessage, fallbackProjectKey?: string, fallbackProviderKey?: ProviderId) => {
      const duplicate = this.db.prepare(`SELECT 1 FROM processed_events WHERE event_key = ?`).get(input.eventKey);
      if (duplicate) {
        return { duplicate: true as const };
      }

      const route = this.ensureRouteAndConversation(
        input.chatKey,
        input.channel,
        input.chatId,
        input.chatType,
        fallbackProjectKey,
        fallbackProviderKey ?? "codex",
      );
      const conversation = this.getConversationOrThrow(route.currentConversationId ?? "");
      const now = nowIso();

      this.db
        .prepare(
          `
          INSERT INTO processed_events(event_key, channel, chat_key, message_id, received_at)
          VALUES (?, ?, ?, ?, ?)
        `,
        )
        .run(input.eventKey, input.channel, input.chatKey, input.messageId, now);

      this.db
        .prepare(
          `
          INSERT INTO tasks(
            id, event_key, conversation_id, channel, chat_key, chat_id, chat_type,
            sender_id, sender_type, sender_name, message_id, context_token, user_text,
            raw_text, normalized_prompt, message_type, input_source, attachments_json,
            project_key, provider_key, status, created_at
          )
          VALUES (
            @id, @eventKey, @conversationId, @channel, @chatKey, @chatId, @chatType,
            @senderId, @senderType, @senderName, @messageId, @contextToken, @userText,
            @rawText, @normalizedPrompt, @messageType, @inputSource, @attachmentsJson,
            @projectKey, @providerKey, 'queued', @createdAt
          )
        `,
        )
        .run({
          id: input.taskId,
          eventKey: input.eventKey,
          conversationId: conversation.id,
          channel: input.channel,
          chatKey: input.chatKey,
          chatId: input.chatId,
          chatType: input.chatType,
          senderId: input.senderId ?? null,
          senderType: input.senderType,
          senderName: input.senderName ?? null,
          messageId: input.messageId,
          contextToken: input.contextToken ?? null,
          userText: input.text,
          rawText: input.rawText,
          normalizedPrompt: input.normalizedPrompt,
          messageType: input.messageType,
          inputSource: input.inputSource,
          attachmentsJson: JSON.stringify(input.attachments),
          projectKey: conversation.projectKey ?? null,
          providerKey: conversation.providerKey,
          createdAt: now,
        });

      for (const attachment of input.attachments) {
        this.db
          .prepare(
            `
            INSERT INTO attachments(
              id, task_id, conversation_id, channel, kind, path, file_name, mime_type, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          )
          .run(
            attachment.id,
            input.taskId,
            conversation.id,
            attachment.source,
            attachment.kind,
            attachment.path,
            attachment.fileName,
            attachment.mimeType ?? null,
            now,
          );
      }

      this.touchConversation(conversation.id, now);
      return { duplicate: false as const, task: this.getTaskOrThrow(input.taskId) };
    });

    return tx(message, defaults.projectKey, defaults.providerKey);
  }

  maybePurgeProcessedEvents(retentionDays: number, minIntervalMs = 60 * 60 * 1000): number {
    if (retentionDays <= 0) {
      return 0;
    }

    const now = Date.now();
    if (now - this.lastProcessedEventPurgeAt < minIntervalMs) {
      return 0;
    }

    this.lastProcessedEventPurgeAt = now;
    return this.purgeProcessedEventsOlderThan(retentionDays);
  }

  purgeProcessedEventsOlderThan(retentionDays: number): number {
    if (retentionDays <= 0) {
      return 0;
    }

    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const result = this.db
      .prepare(
        `
        DELETE FROM processed_events
        WHERE received_at < ?
      `,
      )
      .run(cutoff);

    return result.changes;
  }

  getTask(taskId: string): StoredTask | undefined {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as TaskRow | undefined;
    return row ? this.mapTaskRow(row) : undefined;
  }

  setTaskRoute(taskId: string, projectKey: string | undefined, providerKey: ProviderId): void {
    this.db
      .prepare(
        `
        UPDATE tasks
        SET project_key = ?, provider_key = ?
        WHERE id = ?
      `,
      )
      .run(projectKey ?? null, providerKey, taskId);
  }

  markTaskRunning(taskId: string, projectKey: string | undefined, providerKey: ProviderId): void {
    this.db
      .prepare(
        `
        UPDATE tasks
        SET status = 'running',
            project_key = COALESCE(?, project_key),
            provider_key = ?,
            started_at = ?
        WHERE id = ?
      `,
      )
      .run(projectKey ?? null, providerKey, nowIso(), taskId);
  }

  completeTask(taskId: string, resultExcerpt?: string): void {
    this.db
      .prepare(
        `
        UPDATE tasks
        SET status = 'completed',
            result_excerpt = ?,
            completed_at = ?
        WHERE id = ?
      `,
      )
      .run(resultExcerpt ?? null, nowIso(), taskId);
  }

  failTask(taskId: string, errorMessage: string): void {
    this.db
      .prepare(
        `
        UPDATE tasks
        SET status = 'failed',
            error_message = ?,
            completed_at = ?
        WHERE id = ?
      `,
      )
      .run(errorMessage, nowIso(), taskId);
  }

  ignoreTask(taskId: string, reason: string): void {
    this.db
      .prepare(
        `
        UPDATE tasks
        SET status = 'ignored',
            error_message = ?,
            completed_at = ?
        WHERE id = ?
      `,
      )
      .run(reason, nowIso(), taskId);
  }

  setAckMessageId(taskId: string, messageId?: string): void {
    this.db
      .prepare(
        `
        UPDATE tasks
        SET ack_message_id = ?
        WHERE id = ?
      `,
      )
      .run(messageId ?? null, taskId);
  }

  getRoute(chatKey: string): ChatRoute | undefined {
    const row = this.db.prepare(`SELECT * FROM chat_routes WHERE chat_key = ?`).get(chatKey) as RouteRow | undefined;
    return row ? this.mapRouteRow(row) : undefined;
  }

  getCurrentConversation(chatKey: string): ChatConversation | undefined {
    const route = this.getRoute(chatKey);
    if (!route?.currentConversationId) {
      return undefined;
    }
    return this.getConversation(route.currentConversationId);
  }

  listConversations(chatKey: string): ChatConversation[] {
    const rows = this.db
      .prepare(
        `
        SELECT *
        FROM conversations
        WHERE chat_key = ?
        ORDER BY updated_at DESC, created_at DESC
      `,
      )
      .all(chatKey) as ConversationRow[];
    return rows.map((row) => this.mapConversationRow(row));
  }

  createConversation(
    route: { chatKey: string; channel: ChannelId; chatId: string; chatType: string },
    title: string | undefined,
    projectKey: string | undefined,
    providerKey: ProviderId,
  ): ChatConversation {
    const now = nowIso();
    const id = this.generateConversationId(route.chatKey);
    const safeTitle = this.uniqueConversationTitle(route.chatKey, title?.trim() || "新会话");

    this.db
      .prepare(
        `
        INSERT INTO conversations(id, chat_key, title, project_key, provider_key, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(id, route.chatKey, safeTitle, projectKey ?? null, providerKey, now, now);

    this.db
      .prepare(
        `
        INSERT INTO chat_routes(chat_key, channel, chat_id, chat_type, current_conversation_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_key) DO UPDATE SET
          channel = excluded.channel,
          chat_id = excluded.chat_id,
          chat_type = excluded.chat_type,
          current_conversation_id = excluded.current_conversation_id,
          updated_at = excluded.updated_at
      `,
      )
      .run(route.chatKey, route.channel, route.chatId, route.chatType, id, now, now);

    return this.getConversationOrThrow(id);
  }

  switchConversation(chatKey: string, target: string): ChatConversation | undefined {
    const selected = this.selectConversation(chatKey, target);
    if (!selected) {
      return undefined;
    }

    this.db
      .prepare(
        `
        UPDATE chat_routes
        SET current_conversation_id = ?, updated_at = ?
        WHERE chat_key = ?
      `,
      )
      .run(selected.id, nowIso(), chatKey);

    this.touchConversation(selected.id);
    return this.getConversation(selected.id);
  }

  deleteConversation(chatKey: string, target: string): ChatConversation | undefined {
    const selected = this.selectConversation(chatKey, target);
    if (!selected) {
      return undefined;
    }

    const removed = this.getConversationOrThrow(selected.id);
    this.purgeConversation(selected.id);
    this.ensureCurrentConversationAfterDelete(chatKey);
    return removed;
  }

  clearCurrentConversationSessions(chatKey: string): ChatConversation | undefined {
    const conversation = this.getCurrentConversation(chatKey);
    if (!conversation) {
      return undefined;
    }

    this.db
      .prepare(`DELETE FROM provider_sessions WHERE conversation_id = ?`)
      .run(conversation.id);
    this.touchConversation(conversation.id);
    return this.getConversation(conversation.id);
  }

  setConversationProject(conversationId: string, projectKey: string | undefined): void {
    this.db
      .prepare(
        `
        UPDATE conversations
        SET project_key = ?, updated_at = ?
        WHERE id = ?
      `,
      )
      .run(projectKey ?? null, nowIso(), conversationId);
  }

  setConversationProvider(conversationId: string, providerKey: ProviderId): void {
    this.db
      .prepare(
        `
        UPDATE conversations
        SET provider_key = ?, updated_at = ?
        WHERE id = ?
      `,
      )
      .run(providerKey, nowIso(), conversationId);
  }

  getProviderSessionId(conversationId: string, projectKey: string, providerKey: ProviderId): string | undefined {
    const row = this.db
      .prepare(
        `
        SELECT session_id
        FROM provider_sessions
        WHERE conversation_id = ? AND project_key = ? AND provider_key = ?
      `,
      )
      .get(conversationId, projectKey, providerKey) as { session_id: string } | undefined;
    return row?.session_id;
  }

  saveProviderSessionId(conversationId: string, projectKey: string, providerKey: ProviderId, sessionId: string): void {
    const now = nowIso();
    this.db
      .prepare(
        `
        INSERT INTO provider_sessions(conversation_id, project_key, provider_key, session_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id, project_key, provider_key) DO UPDATE SET
          session_id = excluded.session_id,
          updated_at = excluded.updated_at
      `,
      )
      .run(conversationId, projectKey, providerKey, sessionId, now, now);
    this.touchConversation(conversationId, now);
  }

  clearProviderSession(conversationId: string, projectKey: string, providerKey: ProviderId): void {
    this.db
      .prepare(
        `
        DELETE FROM provider_sessions
        WHERE conversation_id = ? AND project_key = ? AND provider_key = ?
      `,
      )
      .run(conversationId, projectKey, providerKey);
  }

  getLatestTaskSummary(chatKey: string): TaskSummary | undefined {
    const row = this.db
      .prepare(
        `
        SELECT t.id, t.conversation_id, t.channel, t.chat_key, t.chat_type, t.status, t.project_key, t.provider_key,
               t.result_excerpt, t.error_message, t.input_source, t.created_at, t.started_at, t.completed_at,
               c.title
        FROM tasks t
        LEFT JOIN conversations c ON c.id = t.conversation_id
        WHERE t.chat_key = ?
        ORDER BY t.created_at DESC
        LIMIT 1
      `,
      )
      .get(chatKey) as
      | {
          id: string;
          conversation_id: string;
          channel: ChannelId;
          chat_key: string;
          chat_type: string;
          status: TaskStatus;
          project_key: string | null;
          provider_key: ProviderId | null;
          result_excerpt: string | null;
          error_message: string | null;
          input_source: StoredTask["inputSource"];
          created_at: string;
          started_at: string | null;
          completed_at: string | null;
          title: string | null;
        }
      | undefined;

    if (!row) {
      return undefined;
    }

    return {
      id: row.id,
      conversationId: row.conversation_id,
      channel: row.channel,
      chatKey: row.chat_key,
      chatType: row.chat_type,
      title: row.title ?? undefined,
      status: row.status,
      projectKey: row.project_key ?? undefined,
      providerKey: row.provider_key ?? undefined,
      resultExcerpt: row.result_excerpt ?? undefined,
      errorMessage: row.error_message ?? undefined,
      inputSource: row.input_source,
      createdAt: row.created_at,
      startedAt: row.started_at ?? undefined,
      completedAt: row.completed_at ?? undefined,
    };
  }

  listRecentTasks(limit = 12): TaskSummary[] {
    const rows = this.db
      .prepare(
        `
        SELECT t.id, t.conversation_id, t.channel, t.chat_key, t.chat_type, t.status, t.project_key, t.provider_key,
               t.result_excerpt, t.error_message, t.input_source, t.created_at, t.started_at, t.completed_at,
               c.title
        FROM tasks t
        LEFT JOIN conversations c ON c.id = t.conversation_id
        ORDER BY t.created_at DESC
        LIMIT ?
      `,
      )
      .all(limit) as Array<{
        id: string;
        conversation_id: string;
        channel: ChannelId;
        chat_key: string;
        chat_type: string;
        status: TaskStatus;
        project_key: string | null;
        provider_key: ProviderId | null;
        result_excerpt: string | null;
        error_message: string | null;
        input_source: StoredTask["inputSource"];
        created_at: string;
        started_at: string | null;
        completed_at: string | null;
        title: string | null;
      }>;

    return rows.map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      channel: row.channel,
      chatKey: row.chat_key,
      chatType: row.chat_type,
      title: row.title ?? undefined,
      status: row.status,
      projectKey: row.project_key ?? undefined,
      providerKey: row.provider_key ?? undefined,
      resultExcerpt: row.result_excerpt ?? undefined,
      errorMessage: row.error_message ?? undefined,
      inputSource: row.input_source,
      createdAt: row.created_at,
      startedAt: row.started_at ?? undefined,
      completedAt: row.completed_at ?? undefined,
    }));
  }

  listRecentConversations(limit = 12): AdminConversationSummary[] {
    const rows = this.db
      .prepare(
        `
        SELECT id, chat_key, title, project_key, provider_key, updated_at
        FROM conversations
        ORDER BY updated_at DESC
        LIMIT ?
      `,
      )
      .all(limit) as Array<{
        id: string;
        chat_key: string;
        title: string;
        project_key: string | null;
        provider_key: ProviderId;
        updated_at: string;
      }>;

    return rows.map((row) => ({
      id: row.id,
      chatKey: row.chat_key,
      title: row.title,
      projectKey: row.project_key ?? undefined,
      providerKey: row.provider_key,
      updatedAt: row.updated_at,
    }));
  }

  listRecentRoutes(limit = 12): AdminRouteSummary[] {
    const rows = this.db
      .prepare(
        `
        SELECT chat_key, channel, chat_type, chat_id, current_conversation_id, updated_at
        FROM chat_routes
        ORDER BY updated_at DESC
        LIMIT ?
      `,
      )
      .all(limit) as Array<{
        chat_key: string;
        channel: ChannelId;
        chat_type: string;
        chat_id: string;
        current_conversation_id: string | null;
        updated_at: string;
      }>;

    return rows.map((row) => ({
      chatKey: row.chat_key,
      channel: row.channel,
      chatType: row.chat_type,
      chatId: row.chat_id,
      currentConversationId: row.current_conversation_id ?? undefined,
      updatedAt: row.updated_at,
    }));
  }

  getStorageSummary(): AdminStorageSummary {
    const getCount = (table: string) =>
      (this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;

    return {
      tasks: getCount("tasks"),
      conversations: getCount("conversations"),
      routes: getCount("chat_routes"),
      providerSessions: getCount("provider_sessions"),
      attachments: getCount("attachments"),
    };
  }

  purgeAllHistory(): void {
    this.removeFilesForRows(
      this.db.prepare(`SELECT path FROM attachments WHERE path IS NOT NULL AND path != ''`).all() as Array<{ path: string }>,
    );

    this.db.exec(`
      DELETE FROM attachments;
      DELETE FROM tasks;
      DELETE FROM provider_sessions;
      DELETE FROM conversations;
      DELETE FROM chat_routes;
    `);
  }

  purgeAttachments(): number {
    const rows = this.db
      .prepare(`SELECT path FROM attachments WHERE path IS NOT NULL AND path != ''`)
      .all() as Array<{ path: string }>;
    const deleted = this.removeFilesForRows(rows);

    this.db.exec(`DELETE FROM attachments`);
    return deleted;
  }

  purgeConversation(conversationId: string): void {
    const attachmentRows = this.db
      .prepare(`SELECT path FROM attachments WHERE conversation_id = ?`)
      .all(conversationId) as Array<{ path: string }>;
    this.removeFilesForRows(attachmentRows);

    const tx = this.db.transaction((id: string) => {
      this.db.prepare(`DELETE FROM attachments WHERE conversation_id = ?`).run(id);
      this.db.prepare(`DELETE FROM tasks WHERE conversation_id = ?`).run(id);
      this.db.prepare(`DELETE FROM provider_sessions WHERE conversation_id = ?`).run(id);
      this.db.prepare(`DELETE FROM conversations WHERE id = ?`).run(id);
      this.db
        .prepare(
          `
          UPDATE chat_routes
          SET current_conversation_id = NULL, updated_at = ?
          WHERE current_conversation_id = ?
        `,
        )
        .run(nowIso(), id);
    });

    tx(conversationId);
  }

  private ensureRouteAndConversation(
    chatKey: string,
    channel: ChannelId,
    chatId: string,
    chatType: string,
    projectKey: string | undefined,
    providerKey: ProviderId,
  ): ChatRoute {
    const now = nowIso();
    const existingRoute = this.db
      .prepare(`SELECT * FROM chat_routes WHERE chat_key = ?`)
      .get(chatKey) as RouteRow | undefined;

    if (existingRoute?.current_conversation_id) {
      this.db
        .prepare(
          `
          UPDATE chat_routes
          SET channel = ?, chat_id = ?, chat_type = ?, updated_at = ?
          WHERE chat_key = ?
        `,
        )
        .run(channel, chatId, chatType, now, chatKey);
      return this.mapRouteRow({
        ...existingRoute,
        channel,
        chat_id: chatId,
        chat_type: chatType,
        updated_at: now,
      });
    }

    const conversation = this.createConversation({ chatKey, channel, chatId, chatType }, DEFAULT_CONVERSATION_TITLE, projectKey, providerKey);
    return {
      chatKey,
      channel,
      chatId,
      chatType,
      currentConversationId: conversation.id,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
  }

  private ensureCurrentConversationAfterDelete(chatKey: string): void {
    const nextConversation = this.db
      .prepare(
        `
        SELECT id
        FROM conversations
        WHERE chat_key = ?
        ORDER BY updated_at DESC, created_at DESC
        LIMIT 1
      `,
      )
      .get(chatKey) as { id: string } | undefined;

    if (!nextConversation) {
      this.db.prepare(`DELETE FROM chat_routes WHERE chat_key = ?`).run(chatKey);
      return;
    }

    this.db
      .prepare(
        `
        UPDATE chat_routes
        SET current_conversation_id = ?, updated_at = ?
        WHERE chat_key = ?
      `,
      )
      .run(nextConversation.id, nowIso(), chatKey);
  }

  private getConversation(id: string): ChatConversation | undefined {
    const row = this.db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(id) as ConversationRow | undefined;
    return row ? this.mapConversationRow(row) : undefined;
  }

  private getConversationOrThrow(id: string): ChatConversation {
    const conversation = this.getConversation(id);
    if (!conversation) {
      throw new Error(`Conversation not found: ${id}`);
    }
    return conversation;
  }

  private getTaskOrThrow(taskId: string): StoredTask {
    const task = this.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found after insert: ${taskId}`);
    }
    return task;
  }

  private selectConversation(chatKey: string, target: string): ChatConversation | undefined {
    const items = this.listConversations(chatKey);
    const text = target.trim();
    if (!text) {
      return undefined;
    }

    if (/^\d+$/.test(text)) {
      const index = Number(text) - 1;
      return items[index];
    }

    const lowered = text.toLowerCase();
    return items.find(
      (conversation) => conversation.id.toLowerCase() === lowered || conversation.title.toLowerCase() === lowered,
    );
  }

  private uniqueConversationTitle(chatKey: string, title: string): string {
    const existing = new Set(
      this.listConversations(chatKey)
        .map((conversation) => conversation.title.trim())
        .filter(Boolean),
    );

    if (!existing.has(title)) {
      return title;
    }

    let index = 2;
    while (existing.has(`${title} ${index}`)) {
      index += 1;
    }
    return `${title} ${index}`;
  }

  private generateConversationId(chatKey: string): string {
    const safeKey = chatKey.replaceAll(/[^a-zA-Z0-9:_-]+/g, "_").slice(-40);
    return `${safeKey}:${Date.now()}`;
  }

  private touchConversation(conversationId: string, updatedAt = nowIso()): void {
    this.db
      .prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`)
      .run(updatedAt, conversationId);
  }

  private mapConversationRow(row: ConversationRow): ChatConversation {
    return {
      id: row.id,
      chatKey: row.chat_key,
      title: row.title,
      projectKey: row.project_key ?? undefined,
      providerKey: row.provider_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapRouteRow(row: RouteRow): ChatRoute {
    return {
      chatKey: row.chat_key,
      channel: row.channel,
      chatId: row.chat_id,
      chatType: row.chat_type,
      currentConversationId: row.current_conversation_id ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapTaskRow(row: TaskRow): StoredTask {
    return {
      id: row.id,
      eventKey: row.event_key,
      conversationId: row.conversation_id,
      channel: row.channel,
      chatKey: row.chat_key,
      chatId: row.chat_id,
      chatType: row.chat_type,
      senderId: row.sender_id ?? undefined,
      senderType: row.sender_type,
      senderName: row.sender_name ?? undefined,
      messageId: row.message_id,
      contextToken: row.context_token ?? undefined,
      userText: row.user_text,
      rawText: row.raw_text,
      normalizedPrompt: row.normalized_prompt,
      messageType: row.message_type,
      inputSource: row.input_source,
      attachments: this.parseAttachments(row.attachments_json),
      projectKey: row.project_key ?? undefined,
      providerKey: row.provider_key ?? undefined,
      status: row.status,
      resultExcerpt: row.result_excerpt ?? undefined,
      errorMessage: row.error_message ?? undefined,
      ackMessageId: row.ack_message_id ?? undefined,
      createdAt: row.created_at,
      startedAt: row.started_at ?? undefined,
      completedAt: row.completed_at ?? undefined,
    };
  }

  private parseAttachments(value: string): MessageAttachment[] {
    if (!value) {
      return [];
    }

    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as MessageAttachment[]) : [];
    } catch {
      return [];
    }
  }

  private removeFilesForRows(rows: Array<{ path: string }>): number {
    let deleted = 0;

    for (const row of rows) {
      try {
        if (row.path && fs.existsSync(row.path)) {
          fs.rmSync(row.path, { force: true });
          deleted += 1;
        }
      } catch {
        // Best-effort cleanup only.
      }
    }

    return deleted;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS processed_events (
        event_key TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        message_id TEXT NOT NULL,
        received_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_routes (
        chat_key TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL,
        current_conversation_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        chat_key TEXT NOT NULL,
        title TEXT NOT NULL,
        project_key TEXT,
        provider_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_sessions (
        conversation_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        provider_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, project_key, provider_key)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        event_key TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL,
        sender_id TEXT,
        sender_type TEXT NOT NULL,
        sender_name TEXT,
        message_id TEXT NOT NULL,
        context_token TEXT,
        user_text TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        normalized_prompt TEXT NOT NULL,
        message_type TEXT NOT NULL,
        input_source TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        project_key TEXT,
        provider_key TEXT,
        status TEXT NOT NULL,
        result_excerpt TEXT,
        error_message TEXT,
        ack_message_id TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime_type TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_chat_created_at
      ON tasks(chat_key, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_tasks_conversation_created_at
      ON tasks(conversation_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_conversations_chat_updated_at
      ON conversations(chat_key, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_attachments_conversation
      ON attachments(conversation_id, created_at DESC);
    `);
  }
}
