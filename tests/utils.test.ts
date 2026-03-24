import test from "node:test";
import assert from "node:assert/strict";

import { buildProviderPrompt, chunkText, stripMentionTokens } from "../src/utils.js";

test("chunkText splits long messages into multiple chunks", () => {
  const chunks = chunkText("a".repeat(50), 20);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(""), "a".repeat(50));
});

test("stripMentionTokens removes mention placeholders and names", () => {
  const text = "@_user_1 帮我看看";
  const clean = stripMentionTokens(text, [{ key: "@_user_1", name: "Codex" }]);
  assert.equal(clean, "帮我看看");
});

test("buildProviderPrompt leaves text prompts untouched", () => {
  const prompt = buildProviderPrompt({
    normalizedPrompt: "现在项目里有多少个文件？",
    inputSource: "text",
  } as const);

  assert.equal(prompt, "现在项目里有多少个文件？");
});

test("buildProviderPrompt wraps voice prompts with execution guidance", () => {
  const prompt = buildProviderPrompt({
    normalizedPrompt: "现在项目里边有多少个小多少个文件。",
    inputSource: "voice",
  } as const);

  assert.match(prompt, /Treat the following as the user's current task/);
  assert.match(prompt, /Do not paraphrase, rewrite, summarize/);
  assert.match(prompt, /User message: 现在项目里边有多少个小多少个文件。/);
});
