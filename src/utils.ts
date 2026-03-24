import { randomUUID } from "node:crypto";

import type { MentionInfo, StoredTask } from "./types.js";

export function nowIso(): string {
  return new Date().toISOString();
}

export function makeTaskId(): string {
  return randomUUID();
}

export function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") {
    return fallback;
  }

  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

export function parseCsv(value: string | undefined): Set<string> {
  if (!value) {
    return new Set<string>();
  }

  return new Set(
    value
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

export function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replaceAll(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) => vars[key] ?? "");
}

export function chunkText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) {
    return [text];
  }

  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const candidate = text.slice(cursor, cursor + maxChars);
    if (candidate.length < maxChars) {
      chunks.push(candidate);
      break;
    }

    const splitAt = Math.max(candidate.lastIndexOf("\n\n"), candidate.lastIndexOf("\n"), candidate.lastIndexOf(" "));
    const safeSplit = splitAt > maxChars * 0.5 ? splitAt : maxChars;
    chunks.push(candidate.slice(0, safeSplit).trimEnd());
    cursor += safeSplit;
  }

  return chunks.filter(Boolean);
}

export function shorten(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function stripMentionTokens(text: string, mentions: MentionInfo[]): string {
  let normalized = text;

  for (const mention of mentions) {
    if (mention.key) {
      normalized = normalized.replaceAll(mention.key, " ");
    }
    if (mention.name) {
      normalized = normalized.replaceAll(`@${mention.name}`, " ");
    }
  }

  return normalized.replaceAll(/\s+/g, " ").trim();
}

export function buildProviderPrompt(task: Pick<StoredTask, "normalizedPrompt" | "inputSource">): string {
  const prompt = task.normalizedPrompt.trim();
  if (!prompt) {
    return "";
  }

  if (task.inputSource !== "voice") {
    return prompt;
  }

  return [
    "Treat the following as the user's current task to execute inside the project.",
    "Do not paraphrase, rewrite, summarize, or merely restate the request.",
    "If the text contains speech disfluencies, repetitions, or small transcription mistakes, infer the most likely intent and directly complete the task.",
    "Answer in the same language as the user's message unless they explicitly asked for another language.",
    "",
    `User message: ${prompt}`,
  ].join("\n");
}
