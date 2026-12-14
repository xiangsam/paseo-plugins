import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ComposerFileInput, ComposerImageInput } from "../shared/contracts";

const DEFAULT_UPLOADS_DIR = path.join(os.homedir(), ".paseo", "personal-bot", "uploads");
const MAX_IMAGES_PER_MESSAGE = 8;
const MAX_FILES_PER_MESSAGE = 8;
const MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_TEXT_CHARS = 20_000;
const MAX_UPLOAD_FILES_RETAINED = 200;
const UPLOAD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

export interface NormalizedImagePayload {
  data: string;
  mimeType: string;
}

export interface PersistedFileAttachment {
  name: string;
  mimeType: string;
  size: number;
  savedPath: string;
  inlineText?: string;
  truncated?: boolean;
}

function sanitizeFileName(rawName: string): string {
  const base = path.basename(rawName || "attachment").replace(/[\0\r\n]/g, "").trim();
  const cleaned = base
    .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
  return cleaned || "attachment";
}

function stripDataUrlPrefix(raw: string): { mimeType?: string; data: string } {
  const trimmed = raw.trim();
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(trimmed);
  if (match) {
    return { mimeType: match[1].toLowerCase(), data: match[2].trim() };
  }
  return { data: trimmed };
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function validateAndNormalizeImages(
  images: readonly ComposerImageInput[] | undefined,
): NormalizedImagePayload[] {
  if (!images || images.length === 0) return [];
  const out: NormalizedImagePayload[] = [];
  for (const img of images.slice(0, MAX_IMAGES_PER_MESSAGE)) {
    const parsed = stripDataUrlPrefix(img.data ?? "");
    if (!parsed.data) continue;
    const rawMime = (img.mimeType || parsed.mimeType || "image/png").toLowerCase().trim();
    const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
      throw new Error(`Unsupported image type: ${rawMime}`);
    }
    const approxBytes = Math.floor((parsed.data.length * 3) / 4);
    if (approxBytes > MAX_SINGLE_IMAGE_BYTES) {
      throw new Error(
        `Image "${img.name || "image"}" exceeds ${formatByteSize(MAX_SINGLE_IMAGE_BYTES)} limit.`,
      );
    }
    out.push({ data: parsed.data, mimeType });
  }
  return out;
}

async function pruneOldUploads(uploadsDir: string): Promise<void> {
  try {
    const names = await fs.readdir(uploadsDir);
    if (names.length <= MAX_UPLOAD_FILES_RETAINED) return;
    const entries: Array<{ fullPath: string; mtimeMs: number }> = [];
    const cutoff = Date.now() - UPLOAD_RETENTION_MS;
    for (const name of names) {
      const fullPath = path.join(uploadsDir, name);
      try {
        const st = await fs.stat(fullPath);
        if (!st.isFile()) continue;
        if (st.mtimeMs < cutoff) {
          await fs.unlink(fullPath).catch(() => undefined);
        } else {
          entries.push({ fullPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Skip disappearing files
      }
    }
    if (entries.length > MAX_UPLOAD_FILES_RETAINED) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = entries.slice(0, entries.length - MAX_UPLOAD_FILES_RETAINED);
      for (const e of excess) {
        await fs.unlink(e.fullPath).catch(() => undefined);
      }
    }
  } catch {
    // Best-effort pruning
  }
}

export async function persistUploadedFiles(
  files: readonly ComposerFileInput[] | undefined,
  baseDir?: string,
): Promise<PersistedFileAttachment[]> {
  if (!files || files.length === 0) return [];
  const uploadsDir = baseDir ? path.join(baseDir, "uploads") : DEFAULT_UPLOADS_DIR;
  await fs.mkdir(uploadsDir, { recursive: true, mode: 0o700 });

  const results: PersistedFileAttachment[] = [];
  for (const file of files.slice(0, MAX_FILES_PER_MESSAGE)) {
    const safeName = sanitizeFileName(file.name);
    const stamp = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const savedPath = path.join(uploadsDir, `${stamp}-${safeName}`);

    let buf: Buffer;
    let inlineText: string | undefined;
    let truncated = false;

    if (typeof file.textContent === "string") {
      buf = Buffer.from(file.textContent, "utf8");
      if (buf.byteLength > MAX_SINGLE_FILE_BYTES) {
        throw new Error(
          `File "${file.name}" exceeds ${formatByteSize(MAX_SINGLE_FILE_BYTES)} limit.`,
        );
      }
      if (file.textContent.length <= MAX_INLINE_TEXT_CHARS) {
        inlineText = file.textContent;
      } else {
        inlineText = file.textContent.slice(0, MAX_INLINE_TEXT_CHARS);
        truncated = true;
      }
    } else if (typeof file.base64Data === "string" && file.base64Data.trim()) {
      const stripped = stripDataUrlPrefix(file.base64Data).data;
      buf = Buffer.from(stripped, "base64");
      if (buf.byteLength > MAX_SINGLE_FILE_BYTES) {
        throw new Error(
          `File "${file.name}" exceeds ${formatByteSize(MAX_SINGLE_FILE_BYTES)} limit.`,
        );
      }
    } else {
      continue;
    }

    await fs.writeFile(savedPath, buf, { mode: 0o600 });
    results.push({
      name: file.name || safeName,
      mimeType: file.mimeType || "application/octet-stream",
      size: buf.byteLength,
      savedPath,
      ...(inlineText !== undefined ? { inlineText, truncated } : {}),
    });
  }

  void pruneOldUploads(uploadsDir);
  return results;
}

export function buildFinalPromptWithAttachments(
  rawPrompt: string,
  imageCount: number,
  persistedFiles: readonly PersistedFileAttachment[],
): string {
  const trimmed = rawPrompt.trim();
  const sections: string[] = [];

  if (trimmed) {
    sections.push(trimmed);
  } else if (imageCount > 0 && persistedFiles.length === 0) {
    sections.push(
      imageCount === 1
        ? "[Attached 1 image]"
        : `[Attached ${imageCount} images]`,
    );
  } else if (persistedFiles.length > 0) {
    sections.push(
      persistedFiles.length === 1
        ? `[Attached file: ${persistedFiles[0]!.name}]`
        : `[Attached ${persistedFiles.length} files]`,
    );
  }

  if (persistedFiles.length > 0) {
    const fileLines: string[] = ["---", "**Attached files (saved on Vesper host):**"];
    for (const f of persistedFiles) {
      fileLines.push(
        `- [${f.name}](file://${f.savedPath}) (${formatByteSize(f.size)}, ${f.mimeType})`,
      );
      if (typeof f.inlineText === "string" && f.inlineText.trim().length > 0) {
        const ext = path.extname(f.name).replace(/^\./, "").toLowerCase();
        const fence = f.inlineText.includes("```") ? "~~~~" : "```";
        fileLines.push(`${fence}${ext}`);
        fileLines.push(f.inlineText);
        if (f.truncated) {
          fileLines.push(
            `... (truncated inline preview at ${MAX_INLINE_TEXT_CHARS} chars; full file at ${f.savedPath})`,
          );
        }
        fileLines.push(fence);
      }
    }
    sections.push(fileLines.join("\n"));
  }

  return sections.join("\n\n");
}
