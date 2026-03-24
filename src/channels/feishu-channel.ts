import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import * as Lark from "@larksuiteoapi/node-sdk";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import type { Logger } from "pino";

import type {
  ChannelAdapter,
  ChannelReplyReceipt,
  IncomingMessage,
  InputSource,
  LoadedConfig,
  MentionInfo,
  MessageAttachment,
  StoredTask,
} from "../types.js";
import { chunkText, makeTaskId, stripMentionTokens } from "../utils.js";

const execFileAsync = promisify(execFile);

export type FeishuMessageEvent = Parameters<NonNullable<Lark.EventHandles["im.message.receive_v1"]>>[0];
type MessageHandler = (message: IncomingMessage) => void | Promise<void>;

export class FeishuChannel implements ChannelAdapter {
  readonly id = "feishu" as const;
  readonly capabilities = {
    canUpdateMessages: true,
    supportsVoiceInput: false,
    supportsAttachments: false,
  };

  private wsClient?: Lark.WSClient;
  private eventDispatcher?: EventDispatcher;
  private client?: Lark.Client;

  constructor(
    private readonly config: LoadedConfig,
    private readonly logger: Logger,
  ) {}

  async start(onMessage: MessageHandler): Promise<void> {
    if (!this.config.channels.feishu.enabled) {
      return;
    }

    this.capabilities.supportsVoiceInput =
      this.config.channels.feishu.voiceInputEnabled && Boolean(this.config.channels.feishu.voiceTranscriptionCommand);
    this.capabilities.supportsAttachments = this.config.channels.feishu.attachmentsEnabled;
    this.eventDispatcher = this.createEventDispatcher(onMessage);

    if (this.config.channels.feishu.mode === "ws") {
      this.wsClient = new Lark.WSClient({
        appId: this.config.channels.feishu.appId,
        appSecret: this.config.channels.feishu.appSecret,
        loggerLevel: Lark.LoggerLevel.info,
      });
      await this.wsClient.start({ eventDispatcher: this.eventDispatcher });
    }
  }

  close(): void {
    this.wsClient?.close({ force: true });
  }

  getWebhookHandler(): ((req: unknown, res: unknown) => void) | undefined {
    if (!this.eventDispatcher) {
      return undefined;
    }
    return Lark.adaptDefault("/webhook/feishu/event", this.eventDispatcher);
  }

  async replyText(task: StoredTask, text: string): Promise<ChannelReplyReceipt | undefined> {
    const client = this.getClient();
    const chunks = chunkText(text, this.config.service.maxMessageChars);
    let firstMessageId: string | undefined;

    for (const chunk of chunks) {
      const response =
        task.chatType === "p2p"
          ? await client.im.v1.message.create({
              params: { receive_id_type: "chat_id" },
              data: {
                receive_id: task.chatId,
                content: JSON.stringify({ text: chunk }),
                msg_type: "text",
              },
            })
          : await client.im.v1.message.reply({
              path: { message_id: task.messageId },
              data: {
                content: JSON.stringify({ text: chunk }),
                msg_type: "text",
                reply_in_thread: this.config.channels.feishu.replyInThread,
              },
            });

      if (!firstMessageId) {
        firstMessageId = response.data?.message_id;
      }
    }

    return {
      channel: "feishu",
      messageId: firstMessageId,
    };
  }

  async updateText(_task: StoredTask, receipt: ChannelReplyReceipt, text: string): Promise<void> {
    if (!receipt.messageId) {
      return;
    }

    await this.getClient().im.v1.message.update({
      path: { message_id: receipt.messageId },
      data: {
        content: JSON.stringify({ text }),
        msg_type: "text",
      },
    });
  }

  private createEventDispatcher(handler: MessageHandler): EventDispatcher {
    return new Lark.EventDispatcher({
      verificationToken: this.config.channels.feishu.verificationToken,
      encryptKey: this.config.channels.feishu.encryptKey,
      loggerLevel: Lark.LoggerLevel.error,
    }).register({
      "im.message.receive_v1": async (data: FeishuMessageEvent) => {
        const message = await this.normalizeEvent(data);
        if (!message.actionable) {
          return;
        }
        await handler(message);
      },
    });
  }

  private async normalizeEvent(event: FeishuMessageEvent): Promise<IncomingMessage> {
    const mentions: MentionInfo[] = (event.message.mentions ?? []).map((mention) => ({
      key: mention.key,
      name: mention.name,
      openId: mention.id?.open_id,
      userId: mention.id?.user_id,
      unionId: mention.id?.union_id,
    }));

    const rawContent = this.parseContent(event.message.content);
    const isGroup = event.message.chat_type !== "p2p";
    const isBotMentioned = this.config.channels.feishu.botOpenId
      ? mentions.some((mention) => mention.openId === this.config.channels.feishu.botOpenId)
      : mentions.length > 0;

    let rawText = "";
    let normalizedPrompt = "";
    let inputSource: InputSource = "text";
    let attachments: MessageAttachment[] = [];

    if (event.message.message_type === "text") {
      rawText = this.extractText(rawContent, event.message.content);
      rawText = stripMentionTokens(rawText, mentions);
      normalizedPrompt = rawText;
    } else if (event.message.message_type === "audio" && this.config.channels.feishu.voiceInputEnabled) {
      const voiceResult = await this.handleAudioContent(rawContent, event.message.message_id);
      rawText = voiceResult.text;
      normalizedPrompt = voiceResult.prompt;
      inputSource = voiceResult.inputSource;
      attachments = voiceResult.attachments;
    } else if (event.message.message_type === "file" && this.config.channels.feishu.attachmentsEnabled) {
      const attachment = await this.downloadAttachment(rawContent, event.message.message_id, "file");
      attachments = attachment ? [attachment] : [];
      inputSource = attachments.length > 0 ? "file" : "text";
      normalizedPrompt = this.buildPrompt("", attachments);
    }

    const startsWithCommand = rawText.startsWith("/");
    const actionable =
      event.sender.sender_type === "user" &&
      !(isGroup && this.config.channels.feishu.groupRequireMention && !isBotMentioned && !startsWithCommand) &&
      Boolean(rawText || attachments.length);

    return {
      channel: "feishu",
      eventKey: event.event_id || event.uuid || event.message.message_id,
      taskId: makeTaskId(),
      chatKey: `feishu:${event.message.chat_type}:${event.message.chat_id}`,
      chatId: event.message.chat_id,
      chatType: event.message.chat_type,
      senderId: event.sender.sender_id?.open_id,
      senderType: event.sender.sender_type,
      senderName: event.sender.sender_id?.open_id,
      messageId: event.message.message_id,
      messageType: event.message.message_type,
      text: rawText,
      rawText,
      normalizedPrompt: normalizedPrompt || rawText,
      mentions,
      isBotMentioned,
      actionable,
      actionableReason: actionable ? undefined : "message was empty or not eligible",
      inputSource,
      attachments,
      contextToken: undefined,
    };
  }

  private parseContent(rawContent: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(rawContent);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  private extractText(parsedContent: Record<string, unknown>, rawContent: string): string {
    const text = parsedContent.text;
    if (typeof text === "string") {
      return text.trim();
    }

    try {
      const parsed = JSON.parse(rawContent) as { text?: string };
      return parsed.text?.trim() ?? "";
    } catch {
      return rawContent.trim();
    }
  }

  private async handleAudioContent(
    parsedContent: Record<string, unknown>,
    messageId: string,
  ): Promise<{
    text: string;
    prompt: string;
    inputSource: InputSource;
    attachments: MessageAttachment[];
  }> {
    const attachment = await this.downloadAttachment(parsedContent, messageId, "audio");
    if (!attachment) {
      return {
        text: "这条飞书语音暂时无法下载，请稍后重试或改发文字。",
        prompt: "请简短告知用户：这条飞书语音暂时无法下载，请稍后重试或改发文字。",
        inputSource: "voice",
        attachments: [],
      };
    }

    const transcript = await this.transcribeAudio(attachment.path);
    if (transcript) {
      if (this.config.service.deleteAudioAfterTranscription) {
        try {
          fs.rmSync(attachment.path, { force: true });
        } catch {
          // Best-effort cleanup only.
        }
        return {
          text: transcript,
          prompt: transcript,
          inputSource: "voice",
          attachments: [],
        };
      }

      return {
        text: transcript,
        prompt: transcript,
        inputSource: "mixed",
        attachments: [attachment],
      };
    }

    return {
      text: "这条飞书语音转写失败，请稍后重试或改发文字。",
      prompt: "请先简短告知用户：这条飞书语音转写失败，请稍后重试或改发文字。",
      inputSource: "voice",
      attachments: [],
    };
  }

  private async transcribeAudio(filePath: string): Promise<string> {
    const commandTemplate = this.config.channels.feishu.voiceTranscriptionCommand;
    if (!commandTemplate) {
      return "";
    }

    const command = commandTemplate.includes("{input}")
      ? commandTemplate.replaceAll("{input}", JSON.stringify(filePath))
      : `${commandTemplate} ${JSON.stringify(filePath)}`;

    try {
      if (process.platform === "win32") {
        const utf8Command =
          `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
          `$OutputEncoding = [System.Text.Encoding]::UTF8; ` +
          `$env:PYTHONUTF8 = "1"; ` +
          `${command}`;

        const result = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", utf8Command], {
          cwd: this.config.rootDir,
          encoding: "utf8",
          windowsHide: true,
        });
        return result.stdout.trim();
      }

      const result = await execFileAsync("sh", ["-lc", command], {
        cwd: this.config.rootDir,
        encoding: "utf8",
      });
      return result.stdout.trim();
    } catch (error) {
      this.logger.warn({ error, filePath }, "Feishu audio transcription failed");
      return "";
    }
  }

  private async downloadAttachment(
    parsedContent: Record<string, unknown>,
    messageId: string,
    kind: "audio" | "file",
  ): Promise<MessageAttachment | undefined> {
    const fileKey = this.extractString(parsedContent, ["file_key", "fileKey", "audio_key", "audioKey"]);
    if (!fileKey) {
      return undefined;
    }

    const originalName =
      this.extractString(parsedContent, ["file_name", "fileName", "name"]) ??
      `${kind}-${messageId}${kind === "audio" ? ".mp3" : ".bin"}`;
    const safeName = `${Date.now()}-${originalName.replaceAll(/[\\/:*?"<>|]+/g, "_")}`;
    const outputDir = path.join(this.config.service.dataDir, "feishu", "inbound");
    const outputPath = path.join(outputDir, safeName);
    fs.mkdirSync(outputDir, { recursive: true });

    try {
      const resourceType = kind === "audio" ? "file" : "file";
      const response = await (this.getClient().im.messageResource.get({
        params: {
          type: resourceType,
        },
        path: {
          message_id: messageId,
          file_key: fileKey,
        },
      }) as Promise<{ getReadableStream?: () => NodeJS.ReadableStream }>);

      const stream = response.getReadableStream?.();
      if (!stream) {
        return undefined;
      }

      await new Promise<void>((resolve, reject) => {
        const writer = fs.createWriteStream(outputPath);
        stream.on("error", reject);
        writer.on("error", reject);
        writer.on("finish", () => resolve());
        stream.pipe(writer);
      });

      return {
        id: makeTaskId(),
        kind,
        path: outputPath,
        fileName: originalName,
        source: "feishu",
      };
    } catch (error) {
      this.logger.warn({ error, fileKey, kind }, "Failed to download Feishu media attachment");
      return undefined;
    }
  }

  private buildPrompt(text: string, attachments: MessageAttachment[]): string {
    if (attachments.length === 0) {
      return text;
    }

    const refs = attachments.map((attachment) => `- ${attachment.fileName}: ${attachment.path}`);
    const prefix = text || "请先查看下面的本地附件，再结合用户意图回答。";
    return [prefix, "", "本地附件：", ...refs].join("\n");
  }

  private extractString(parsedContent: Record<string, unknown>, keys: string[]): string | undefined {
    for (const key of keys) {
      const value = parsedContent[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  }

  private getClient(): Lark.Client {
    if (!this.client) {
      this.client = new Lark.Client({
        appId: this.config.channels.feishu.appId,
        appSecret: this.config.channels.feishu.appSecret,
        appType: Lark.AppType.SelfBuild,
        domain: Lark.Domain.Feishu,
        loggerLevel: Lark.LoggerLevel.error,
      });
    }

    return this.client;
  }
}
