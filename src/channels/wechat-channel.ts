import { spawn } from "node:child_process";
import fs from "node:fs";

import type { Logger } from "pino";

import type {
  ChannelAdapter,
  ChannelReplyReceipt,
  ChannelRuntimeState,
  IncomingMessage,
  InputSource,
  LoadedConfig,
  MessageAttachment,
  StoredTask,
} from "../types.js";
import { chunkText, makeTaskId } from "../utils.js";

const CHANNEL_VERSION = "1.2.1";
const HTTP_TIMEOUT_MS = 45_000;

type WeChatMedia = {
  encrypt_query_param: string;
  aes_key: string;
};

type WeChatMessageItem =
  | { type: 1; text_item?: { text?: string } }
  | { type: 2; image_item?: { media?: WeChatMedia; aeskey?: string } }
  | { type: 3; voice_item?: { media?: WeChatMedia; text?: string; encode_type?: number } }
  | { type: 4; file_item?: { media?: WeChatMedia; file_name?: string } }
  | { type: 5; video_item?: { media?: WeChatMedia } }
  | { type: number; [key: string]: unknown };

type WeChatMessage = {
  message_id: number;
  from_user_id: string;
  to_user_id: string;
  client_id?: string;
  create_time_ms?: number;
  message_type: number;
  message_state?: number;
  context_token: string;
  item_list: WeChatMessageItem[];
};

type WeChatUpdateResponse = {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msg?: string;
  msgs?: WeChatMessage[];
  get_updates_buf?: string;
};

type WeChatApiEnvelope = {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msg?: string;
};

class WeChatApiError extends Error {
  constructor(
    readonly action: string,
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "WeChatApiError";
  }
}

function readWechatApiCode(payload: WeChatApiEnvelope): number {
  const raw = payload.errcode ?? payload.ret ?? 0;
  const code = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(code) ? code : 0;
}

function readWechatApiMessage(payload: WeChatApiEnvelope): string {
  return String(payload.errmsg ?? payload.msg ?? "").trim();
}

export function getWechatApiError(action: string, payload: WeChatApiEnvelope): WeChatApiError | undefined {
  const code = readWechatApiCode(payload);
  if (code === 0) {
    return undefined;
  }

  const detail = readWechatApiMessage(payload);
  return new WeChatApiError(action, code, detail || `${action} failed with code ${code}`);
}

function isWechatSessionExpiredError(error: unknown): error is WeChatApiError {
  return (
    error instanceof WeChatApiError &&
    (error.code === -14 || /session timeout/i.test(error.message))
  );
}

function randomWechatUin(): string {
  const value = Buffer.allocUnsafe(4);
  value.writeUInt32BE(Math.floor(Math.random() * 0xffffffff), 0);
  return Buffer.from(String(value.readUInt32BE(0)), "utf8").toString("base64");
}

export class WeChatChannel implements ChannelAdapter {
  readonly id = "wechat" as const;
  readonly capabilities = {
    canUpdateMessages: false,
    supportsVoiceInput: true,
    supportsAttachments: true,
  };

  private running = false;
  private pollCursor = "";
  private pollPromise?: Promise<void>;
  private lastState?: ChannelRuntimeState;

  constructor(
    private readonly config: LoadedConfig,
    private readonly logger: Logger,
    private readonly onStateChange?: (state: ChannelRuntimeState) => void,
  ) {}

  async start(onMessage: (message: IncomingMessage) => void | Promise<void>): Promise<void> {
    if (!this.config.channels.wechat.enabled) {
      return;
    }

    this.capabilities.supportsVoiceInput = this.config.channels.wechat.voiceInputEnabled;
    this.capabilities.supportsAttachments = this.config.channels.wechat.attachmentsEnabled;
    this.running = true;
    this.reportState(true, "微信 iLink 轮询已启动。");
    this.pollPromise = this.pollLoop(onMessage);
  }

  close(): void {
    this.running = false;
  }

  async replyText(task: StoredTask, text: string): Promise<ChannelReplyReceipt | undefined> {
    if (!task.senderId || !task.contextToken) {
      throw new Error("WeChat reply is missing senderId or contextToken.");
    }

    const chunks = chunkText(text, this.config.service.maxMessageChars);
    for (const chunk of chunks) {
      await this.sendMessage(task.senderId, task.contextToken, chunk);
    }

    return {
      channel: "wechat",
    };
  }

  async updateText(task: StoredTask, _receipt: ChannelReplyReceipt, text: string): Promise<void> {
    await this.replyText(task, text);
  }

  private async pollLoop(onMessage: (message: IncomingMessage) => void | Promise<void>): Promise<void> {
    while (this.running) {
      try {
        const updates = await this.getUpdates();
        for (const message of updates.msgs ?? []) {
          if (message.message_type !== 1) {
            continue;
          }

          const normalized = await this.normalizeMessage(message);
          if (!normalized.actionable) {
            continue;
          }

          await onMessage(normalized);
        }
      } catch (error) {
        this.handleRuntimeError(error, "polling");
        this.logger.warn({ error }, "WeChat polling failed");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  private async getUpdates(): Promise<WeChatUpdateResponse> {
    const body = JSON.stringify({
      get_updates_buf: this.pollCursor,
      base_info: { channel_version: CHANNEL_VERSION },
    });

    const response = await fetch(`${this.config.channels.wechat.baseUrl}/ilink/bot/getupdates`, {
      method: "POST",
      headers: this.headers(body),
      body,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`WeChat getupdates failed: HTTP ${response.status}`);
    }

    const parsed = (await response.json()) as WeChatUpdateResponse;
    const apiError = getWechatApiError("WeChat getupdates", parsed);
    if (apiError) {
      throw apiError;
    }

    if (parsed.get_updates_buf) {
      this.pollCursor = parsed.get_updates_buf;
    }

    this.reportState(true, "微信 iLink 轮询已启动。");

    return parsed;
  }

  private async sendMessage(toUserId: string, contextToken: string, text: string): Promise<void> {
    const body = JSON.stringify({
      msg: {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: `wechat2codex:${Date.now()}`,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
        context_token: contextToken,
      },
      base_info: { channel_version: CHANNEL_VERSION },
    });

    const response = await fetch(`${this.config.channels.wechat.baseUrl}/ilink/bot/sendmessage`, {
      method: "POST",
      headers: this.headers(body),
      body,
    });

    if (!response.ok) {
      throw new Error(`WeChat sendmessage failed: HTTP ${response.status}`);
    }

    const parsed = (await response.json()) as WeChatApiEnvelope;
    const apiError = getWechatApiError("WeChat sendmessage", parsed);
    if (apiError) {
      this.handleRuntimeError(apiError, "reply");
      throw apiError;
    }

    this.reportState(true, "微信 iLink 轮询已启动。");
  }

  private async normalizeMessage(message: WeChatMessage): Promise<IncomingMessage> {
    const textParts: string[] = [];
    const voiceParts: string[] = [];

    for (const item of message.item_list ?? []) {
      const textValue = (item as { text_item?: { text?: string } }).text_item?.text;
      const voiceValue = (item as { voice_item?: { text?: string } }).voice_item?.text;

      if (item.type === 1 && textValue) {
        textParts.push(textValue.trim());
      } else if (item.type === 3 && voiceValue && this.config.channels.wechat.voiceInputEnabled) {
        voiceParts.push(voiceValue.trim());
      }
    }

    const rawText = [...textParts, ...voiceParts].filter(Boolean).join("\n").trim();
    const attachments = this.removeTranscribedVoiceAttachments(
      await this.collectAttachments(message),
      voiceParts.some(Boolean),
    );
    const inputSource = this.resolveInputSource(textParts, voiceParts, attachments);
    const normalizedPrompt = this.buildPrompt(rawText, attachments);
    const actionable =
      (!this.config.channels.wechat.allowedUserIds.size ||
        this.config.channels.wechat.allowedUserIds.has(message.from_user_id)) &&
      Boolean(rawText || attachments.length);

    return {
      channel: "wechat",
      eventKey: `wechat:${message.message_id}`,
      taskId: makeTaskId(),
      chatKey: `wechat:direct:${message.from_user_id}`,
      chatId: message.from_user_id,
      chatType: "direct",
      senderId: message.from_user_id,
      senderType: "user",
      senderName: message.from_user_id,
      messageId: String(message.message_id),
      contextToken: message.context_token,
      messageType: "text",
      text: rawText,
      rawText,
      normalizedPrompt,
      mentions: [],
      isBotMentioned: false,
      actionable,
      actionableReason: actionable ? undefined : "wechat message did not produce text or allowed attachments",
      inputSource,
      attachments,
    };
  }

  private removeTranscribedVoiceAttachments(
    attachments: MessageAttachment[],
    hasTranscribedVoice: boolean,
  ): MessageAttachment[] {
    if (!hasTranscribedVoice || !this.config.service.deleteAudioAfterTranscription) {
      return attachments;
    }

    return attachments.filter((attachment) => {
      if (attachment.kind !== "audio") {
        return true;
      }

      try {
        fs.rmSync(attachment.path, { force: true });
      } catch {
        // Best-effort cleanup only.
      }

      return false;
    });
  }

  private async collectAttachments(message: WeChatMessage): Promise<MessageAttachment[]> {
    if (!this.config.channels.wechat.attachmentsEnabled || !this.config.channels.wechat.cdnBaseUrl) {
      return [];
    }

    const scriptPath = `${this.config.rootDir}\\scripts\\wechat-media-cli.mjs`;
    const payload = {
      account: {
        token: this.config.channels.wechat.botToken,
        baseUrl: this.config.channels.wechat.baseUrl,
        cdnBaseUrl: this.config.channels.wechat.cdnBaseUrl,
      },
      message,
      workDir: this.config.service.dataDir,
    };

    try {
      const parsed = await this.runMediaScript(scriptPath, payload);
      const imageAttachments: MessageAttachment[] = [];
      for (const item of parsed.images ?? []) {
        const pathValue = String(item.path || "").trim();
        const fileName = String(item.fileName || "").trim();
        if (!pathValue || !fileName) {
          continue;
        }
        imageAttachments.push({
          id: makeTaskId(),
          kind: "image",
          path: pathValue,
          fileName,
          mimeType: item.mimeType,
          source: "wechat",
        });
      }

      const fileAttachments: MessageAttachment[] = [];
      for (const item of parsed.files ?? []) {
        const pathValue = String(item.path || "").trim();
        const fileName = String(item.fileName || "").trim();
        if (!pathValue || !fileName) {
          continue;
        }
        fileAttachments.push({
          id: makeTaskId(),
          kind: item.kind === "video" ? "video" : item.kind === "audio" ? "audio" : "file",
          path: pathValue,
          fileName,
          mimeType: item.mimeType,
          source: "wechat",
        });
      }

      return [...imageAttachments, ...fileAttachments];
    } catch (error) {
      this.logger.warn({ error }, "Failed to collect inbound WeChat media");
      return [];
    }
  }

  private resolveInputSource(
    textParts: string[],
    voiceParts: string[],
    attachments: MessageAttachment[],
  ): InputSource {
    const hasText = textParts.some(Boolean);
    const hasVoice = voiceParts.some(Boolean);
    const kinds = new Set(attachments.map((item) => item.kind));

    if ((hasText || hasVoice) && attachments.length > 0) {
      return "mixed";
    }
    if (hasVoice && !hasText) {
      return "voice";
    }
    if (kinds.has("image")) {
      return "image";
    }
    if (kinds.has("video")) {
      return "video";
    }
    if (kinds.has("audio")) {
      return "voice";
    }
    if (kinds.has("file")) {
      return "file";
    }
    return "text";
  }

  private buildPrompt(text: string, attachments: MessageAttachment[]): string {
    if (attachments.length === 0) {
      return text;
    }

    const refs = attachments.map((attachment) => `- ${attachment.fileName}: ${attachment.path}`);
    const prefix = text || "请先查看下面的本地附件，再结合用户意图回答。";
    return [prefix, "", "本地附件：", ...refs].join("\n");
  }

  private headers(body: string): Record<string, string> {
    return {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: `Bearer ${this.config.channels.wechat.botToken}`,
      "Content-Length": String(Buffer.byteLength(body)),
      "X-WECHAT-UIN": this.config.channels.wechat.wechatUin || randomWechatUin(),
    };
  }

  private handleRuntimeError(error: unknown, phase: "polling" | "reply"): void {
    if (isWechatSessionExpiredError(error)) {
      this.reportState(
        false,
        `微信 iLink 会话已过期（${phase === "reply" ? "发送回复失败" : "轮询失败"}），请在管理台重新扫码登录并重启服务。`,
      );
      return;
    }

    if (error instanceof Error) {
      this.reportState(false, `${phase === "reply" ? "微信回复失败" : "微信轮询失败"}：${error.message}`);
      return;
    }

    this.reportState(false, phase === "reply" ? "微信回复失败。" : "微信轮询失败。");
  }

  private reportState(ready: boolean, message: string): void {
    if (!this.onStateChange) {
      return;
    }

    const next: ChannelRuntimeState = {
      id: "wechat",
      enabled: this.config.channels.wechat.enabled,
      ready,
      message,
    };

    if (
      this.lastState &&
      this.lastState.ready === next.ready &&
      this.lastState.message === next.message &&
      this.lastState.enabled === next.enabled
    ) {
      return;
    }

    this.lastState = next;
    this.onStateChange(next);
  }

  private async runMediaScript(
    scriptPath: string,
    payload: unknown,
  ): Promise<{ images?: Array<Record<string, string>>; files?: Array<Record<string, string>> }> {
    return await new Promise((resolve, reject) => {
      const proc = spawn("node", [scriptPath, "collect-inbound"], {
        cwd: this.config.rootDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";

      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(stderr.trim() || `wechat-media-cli exited with code ${code}`));
          return;
        }

        try {
          resolve(stdout.trim() ? JSON.parse(stdout) : { images: [], files: [] });
        } catch (error) {
          reject(error);
        }
      });

      proc.stdin.end(JSON.stringify(payload));
    });
  }
}
