import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ComposerFileInput,
  ComposerImageInput,
  PersistedMessageImageRef,
  PersistedMessageImagesEntry,
} from "../shared/contracts";

const DEFAULT_BOT_HOME_DIR = path.join(os.homedir(), ".paseo", "personal-bot");
const DEFAULT_UPLOADS_DIR = path.join(DEFAULT_BOT_HOME_DIR, "uploads");
const MESSAGE_IMAGES_FILE = "message-images.json";
const MAX_MESSAGE_IMAGE_ENTRIES = 200;
const MAX_IMAGES_PER_MESSAGE = 8;
const MAX_FILES_PER_MESSAGE = 8;
const MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_TEXT_CHARS = 4_000;
const MAX_UPLOAD_FILES_RETAINED = 200;
const UPLOAD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

let manifestWriteChain: Promise<void> = Promise.resolve();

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

/**
 * Validates images AND persists copies to `<baseDir>/uploads/` so they remain viewable
 * across thread switches and reloads even when a provider (e.g. Pi) omits `item.images`
 * from Paseo's persisted `user_message` timeline entry.
 */
export async function persistUploadedImages(
  images: readonly ComposerImageInput[] | undefined,
  baseDir?: string,
): Promise<{
  normalized: NormalizedImagePayload[];
  persisted: PersistedMessageImageRef[];
}> {
  const normalized = validateAndNormalizeImages(images);
  if (normalized.length === 0) {
    return { normalized: [], persisted: [] };
  }
  const uploadsDir = baseDir ? path.join(baseDir, "uploads") : DEFAULT_UPLOADS_DIR;
  await fs.mkdir(uploadsDir, { recursive: true, mode: 0o700 });

  const persisted: PersistedMessageImageRef[] = [];
  for (let i = 0; i < normalized.length; i++) {
    const norm = normalized[i]!;
    const raw = images?.[i];
    const ext = MIME_TO_EXT[norm.mimeType] || ".png";
    const baseName = raw?.name ? sanitizeFileName(raw.name) : `image-${i + 1}${ext}`;
    const finalName = path.extname(baseName) ? baseName : `${baseName}${ext}`;
    const id = `img-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const savedPath = path.join(uploadsDir, `${id}-${finalName}`);
    const buf = Buffer.from(norm.data, "base64");
    await fs.writeFile(savedPath, buf, { mode: 0o600 });
    persisted.push({
      id,
      fileName: raw?.name || finalName,
      mimeType: norm.mimeType,
      size: buf.byteLength,
      path: savedPath,
    });
  }

  void pruneOldUploads(uploadsDir);
  return { normalized, persisted };
}

export async function readMessageImages(
  baseDir?: string,
): Promise<PersistedMessageImagesEntry[]> {
  const filePath = path.join(baseDir ?? DEFAULT_BOT_HOME_DIR, MESSAGE_IMAGES_FILE);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: PersistedMessageImagesEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (typeof r.agentId !== "string" || typeof r.text !== "string" || !Array.isArray(r.images)) {
        continue;
      }
      const imgs: PersistedMessageImageRef[] = [];
      for (const img of r.images) {
        if (!img || typeof img !== "object") continue;
        const ir = img as Record<string, unknown>;
        if (typeof ir.path !== "string" || !ir.path.trim()) continue;
        imgs.push({
          id: typeof ir.id === "string" ? ir.id : String(imgs.length),
          fileName: typeof ir.fileName === "string" ? ir.fileName : "image.png",
          mimeType: typeof ir.mimeType === "string" ? ir.mimeType : "image/png",
          size: typeof ir.size === "number" ? ir.size : 0,
          path: ir.path,
        });
      }
      if (imgs.length === 0) continue;
      out.push({
        agentId: r.agentId,
        ...(typeof r.messageId === "string" && r.messageId.trim()
          ? { messageId: r.messageId.trim() }
          : {}),
        text: r.text,
        sentAtMs: typeof r.sentAtMs === "number" ? r.sentAtMs : 0,
        images: imgs,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function recordMessageImages(
  entry: PersistedMessageImagesEntry,
  baseDir?: string,
): Promise<void> {
  if (!entry.images || entry.images.length === 0) return;
  const dir = baseDir ?? DEFAULT_BOT_HOME_DIR;
  const filePath = path.join(dir, MESSAGE_IMAGES_FILE);
  const run = async () => {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const existing = await readMessageImages(dir);
    const next = [...existing, entry].slice(-MAX_MESSAGE_IMAGE_ENTRIES);
    const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(next, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(tmpPath, filePath);
  };
  manifestWriteChain = manifestWriteChain.then(run, run);
  await manifestWriteChain;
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
        // Large text files (e.g. HTML/JSON/logs) stay on disk so Commander context stays lean;
        // workers read the full saved file directly via its host path.
        inlineText = undefined;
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
