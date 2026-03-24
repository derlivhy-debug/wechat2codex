#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const CHANNEL_VERSION = "1.2.1";

const MESSAGE_ITEM_TYPE = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
};

const EXT_TO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".amr": "audio/amr",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".silk": "audio/silk",
};

function randomWechatUin() {
  const value = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(value), "utf8").toString("base64");
}

function ensureTrailingSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

function buildHeaders(token, body) {
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    Authorization: `Bearer ${token}`,
    "X-WECHAT-UIN": randomWechatUin(),
    "Content-Length": String(Buffer.byteLength(body)),
  };
}

function buildCdnDownloadUrl(cdnBaseUrl, encryptedQueryParam) {
  return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(`invalid aes_key length: ${decoded.length}`);
}

function decryptAesEcb(ciphertext, key) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`fetch failed ${res.status} ${res.statusText}: ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function downloadAndDecryptMedia(encryptedQueryParam, aesKeyBase64, cdnBaseUrl) {
  const encrypted = await fetchBuffer(buildCdnDownloadUrl(cdnBaseUrl, encryptedQueryParam));
  if (!aesKeyBase64) {
    return encrypted;
  }
  return decryptAesEcb(encrypted, parseAesKey(aesKeyBase64));
}

function detectImageExtension(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return ".png";
  }
  if (buf.length >= 3 && buf.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return ".jpg";
  }
  if (buf.length >= 6) {
    const head = buf.subarray(0, 6).toString("ascii");
    if (head === "GIF87a" || head === "GIF89a") {
      return ".gif";
    }
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return ".webp";
  }
  if (buf.length >= 2 && buf.subarray(0, 2).equals(Buffer.from([0x42, 0x4d]))) {
    return ".bmp";
  }
  return ".png";
}

function mimeFromExtension(ext) {
  return EXT_TO_MIME[ext.toLowerCase()] || "application/octet-stream";
}

function mimeFromFilePath(filePath) {
  return mimeFromExtension(path.extname(filePath));
}

function ensureFileName(name, fallback) {
  const trimmed = String(name || "").trim();
  return trimmed || fallback;
}

function uniqueName(prefix, ext) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
}

async function saveBuffer(baseDir, fileName, buf) {
  await fs.mkdir(baseDir, { recursive: true });
  const resolved = path.join(baseDir, fileName);
  await fs.writeFile(resolved, buf);
  return resolved;
}

function collectCandidateMediaItems(itemList) {
  const result = [];
  const seen = new Set();

  for (const item of itemList || []) {
    if (!item || typeof item !== "object") {
      continue;
    }

    const type = item.type;
    if ([MESSAGE_ITEM_TYPE.IMAGE, MESSAGE_ITEM_TYPE.VOICE, MESSAGE_ITEM_TYPE.FILE, MESSAGE_ITEM_TYPE.VIDEO].includes(type)) {
      const media = item.media || item.image_item?.media || item.voice_item?.media || item.file_item?.media || item.video_item?.media || {};
      const key = `${type}:${JSON.stringify(media)}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push(item);
      }
    }
  }

  return result;
}

async function collectInboundMedia(input) {
  const { account, message, workDir } = input;
  const attachDir = path.join(workDir, ".wechat-agent", "attachments");
  const images = [];
  const files = [];

  for (const item of collectCandidateMediaItems(message?.item_list)) {
    if (item.type === MESSAGE_ITEM_TYPE.IMAGE) {
      const media = item.image_item?.media;
      if (!media?.encrypt_query_param) {
        continue;
      }
      const aesKeyBase64 = item.image_item?.aeskey
        ? Buffer.from(item.image_item.aeskey, "hex").toString("base64")
        : media.aes_key;
      const buf = await downloadAndDecryptMedia(media.encrypt_query_param, aesKeyBase64, account.cdnBaseUrl);
      const ext = detectImageExtension(buf);
      const fileName = uniqueName("image", ext);
      const savedPath = await saveBuffer(attachDir, fileName, buf);
      images.push({
        kind: "image",
        path: savedPath,
        fileName,
        mimeType: mimeFromExtension(ext),
      });
      continue;
    }

    if (item.type === MESSAGE_ITEM_TYPE.FILE) {
      const media = item.file_item?.media;
      if (!media?.encrypt_query_param || !media.aes_key) {
        continue;
      }
      const buf = await downloadAndDecryptMedia(media.encrypt_query_param, media.aes_key, account.cdnBaseUrl);
      const fileName = ensureFileName(item.file_item?.file_name, uniqueName("file", ".bin"));
      const savedPath = await saveBuffer(attachDir, fileName, buf);
      files.push({
        kind: "file",
        path: savedPath,
        fileName,
        mimeType: mimeFromFilePath(fileName),
      });
      continue;
    }

    if (item.type === MESSAGE_ITEM_TYPE.VIDEO) {
      const media = item.video_item?.media;
      if (!media?.encrypt_query_param || !media.aes_key) {
        continue;
      }
      const buf = await downloadAndDecryptMedia(media.encrypt_query_param, media.aes_key, account.cdnBaseUrl);
      const fileName = uniqueName("video", ".mp4");
      const savedPath = await saveBuffer(attachDir, fileName, buf);
      files.push({
        kind: "video",
        path: savedPath,
        fileName,
        mimeType: "video/mp4",
      });
      continue;
    }

    if (item.type === MESSAGE_ITEM_TYPE.VOICE) {
      const media = item.voice_item?.media;
      if (!media?.encrypt_query_param || !media.aes_key) {
        continue;
      }
      const encodeType = Number(item.voice_item?.encode_type || 0);
      const ext = encodeType === 7 ? ".mp3" : encodeType === 8 ? ".ogg" : encodeType === 5 ? ".amr" : ".silk";
      const buf = await downloadAndDecryptMedia(media.encrypt_query_param, media.aes_key, account.cdnBaseUrl);
      const fileName = uniqueName("voice", ext);
      const savedPath = await saveBuffer(attachDir, fileName, buf);
      files.push({
        kind: "audio",
        path: savedPath,
        fileName,
        mimeType: mimeFromExtension(ext),
      });
    }
  }

  return { images, files };
}

async function main() {
  const command = process.argv[2];
  if (command !== "collect-inbound") {
    throw new Error(`Unsupported command: ${command || "(empty)"}`);
  }

  const raw = await new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(chunks.join("")));
    process.stdin.on("error", reject);
  });

  const payload = raw ? JSON.parse(raw) : {};
  if (!payload?.account?.token || !payload?.account?.baseUrl || !payload?.account?.cdnBaseUrl) {
    throw new Error("Missing WeChat account config.");
  }

  const result = await collectInboundMedia({
    ...payload,
    account: {
      token: payload.account.token,
      baseUrl: ensureTrailingSlash(payload.account.baseUrl).replace(/\/$/, ""),
      cdnBaseUrl: ensureTrailingSlash(payload.account.cdnBaseUrl).replace(/\/$/, ""),
      channelVersion: CHANNEL_VERSION,
    },
  });

  process.stdout.write(JSON.stringify(result));
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(message);
  process.exit(1);
});
