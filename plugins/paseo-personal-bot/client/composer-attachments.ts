import type { ComposerFileInput, ComposerImageInput } from "../shared/contracts";

export const MAX_COMPOSER_IMAGES = 8;
export const MAX_COMPOSER_FILES = 8;
export const MAX_COMPOSER_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_TEXT_FILE_BYTES = 2 * 1024 * 1024;

const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

const TEXT_FILE_EXT_RE =
  /\.(?:txt|md|markdown|mdx|json|jsonl|ya?ml|toml|ini|cfg|conf|env|log|csv|tsv|xml|html?|css|scss|less|svg|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|pyi|sh|bash|zsh|fish|ps1|go|rs|java|kt|scala|c|cc|cpp|cxx|h|hpp|cs|rb|php|lua|sql|graphql|gql|proto|tf|dockerfile|makefile|gitignore|diff|patch)$/i;

export interface DraftImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  data: string;
  previewUri: string;
}

export interface DraftFileAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  textContent?: string;
  base64Data?: string;
}

export interface ComposerAttachmentsPayload {
  images?: ComposerImageInput[];
  files?: ComposerFileInput[];
  previewImages?: Array<{ id: string; name: string; previewUri: string }>;
  fileNames?: string[];
}

export interface BrowserFileLike {
  name: string;
  type: string;
  size: number;
}

interface BrowserFileListLike {
  length: number;
  [index: number]: BrowserFileLike | undefined;
}

interface BrowserFileReaderLike {
  result: string | ArrayBuffer | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(file: BrowserFileLike): void;
  readAsText(file: BrowserFileLike): void;
}

interface BrowserInputLike {
  type: string;
  multiple: boolean;
  accept: string;
  style: Record<string, string>;
  files: BrowserFileListLike | null;
  onchange: (() => void) | null;
  click(): void;
  remove?: () => void;
}

interface BrowserDocumentLike {
  createElement(tag: string): BrowserInputLike;
  body?: { appendChild(node: unknown): void };
}

interface BrowserClipboardDataLike {
  files?: BrowserFileListLike;
  items?: {
    length: number;
    [index: number]:
      | {
          kind?: string;
          type?: string;
          getAsFile?: () => BrowserFileLike | null;
        }
      | undefined;
  };
}

interface BrowserDragEventLike {
  dataTransfer?: BrowserClipboardDataLike & {
    types?: ArrayLike<string>;
    dropEffect?: string;
  };
  clipboardData?: BrowserClipboardDataLike;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileReaderCtor(): (new () => BrowserFileReaderLike) | null {
  const g = globalThis as unknown as { FileReader?: new () => BrowserFileReaderLike };
  return typeof g.FileReader === "function" ? g.FileReader : null;
}

function readAsDataUrl(file: BrowserFileLike): Promise<string> {
  return new Promise((resolve, reject) => {
    const Ctor = getFileReaderCtor();
    if (!Ctor) {
      reject(new Error("FileReader is unavailable in this environment."));
      return;
    }
    const reader = new Ctor();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Could not read file as data URL."));
      }
    };
    reader.onerror = () => reject(new Error(`Failed to read ${file.name || "file"}.`));
    reader.readAsDataURL(file);
  });
}

function readAsText(file: BrowserFileLike): Promise<string> {
  return new Promise((resolve, reject) => {
    const Ctor = getFileReaderCtor();
    if (!Ctor) {
      reject(new Error("FileReader is unavailable in this environment."));
      return;
    }
    const reader = new Ctor();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Could not read file as text."));
      }
    };
    reader.onerror = () => reject(new Error(`Failed to read ${file.name || "file"}.`));
    reader.readAsText(file);
  });
}

function stripDataUrl(dataUrl: string): { mimeType?: string; base64: string } {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (match) {
    return { mimeType: match[1].toLowerCase(), base64: match[2].trim() };
  }
  return { base64: dataUrl.trim() };
}

function inferImageMimeFromName(name: string): string | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return null;
}

function isLikelyTextFile(file: BrowserFileLike): boolean {
  const mime = (file.type || "").toLowerCase();
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "application/xml" ||
    mime === "application/x-yaml"
  ) {
    return true;
  }
  return TEXT_FILE_EXT_RE.test(file.name || "");
}

function makeAttachmentId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export async function processBrowserFiles(
  rawFiles: readonly BrowserFileLike[],
  existingCounts: { images: number; files: number },
): Promise<{
  images: DraftImageAttachment[];
  files: DraftFileAttachment[];
  errors: string[];
}> {
  const images: DraftImageAttachment[] = [];
  const files: DraftFileAttachment[] = [];
  const errors: string[] = [];

  let imgCount = existingCounts.images;
  let fileCount = existingCounts.files;

  for (const f of rawFiles) {
    const rawMime = (f.type || "").toLowerCase().trim();
    const inferredImgMime =
      SUPPORTED_IMAGE_MIMES.has(rawMime)
        ? rawMime === "image/jpg"
          ? "image/jpeg"
          : rawMime
        : inferImageMimeFromName(f.name || "");

    if (f.size > MAX_COMPOSER_ATTACHMENT_BYTES) {
      errors.push(
        `${f.name || "Attachment"} exceeds ${formatAttachmentSize(MAX_COMPOSER_ATTACHMENT_BYTES)}.`,
      );
      continue;
    }

    if (inferredImgMime) {
      if (imgCount >= MAX_COMPOSER_IMAGES) {
        errors.push(`Maximum ${MAX_COMPOSER_IMAGES} images per message.`);
        continue;
      }
      try {
        const dataUrl = await readAsDataUrl(f);
        const parsed = stripDataUrl(dataUrl);
        if (!parsed.base64) continue;
        imgCount += 1;
        images.push({
          id: makeAttachmentId("img"),
          name: f.name || `image-${imgCount}.${inferredImgMime.split("/")[1] || "png"}`,
          mimeType: inferredImgMime,
          size: f.size,
          data: parsed.base64,
          previewUri: dataUrl,
        });
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      continue;
    }

    if (fileCount >= MAX_COMPOSER_FILES) {
      errors.push(`Maximum ${MAX_COMPOSER_FILES} files per message.`);
      continue;
    }

    try {
      const name = f.name || `file-${fileCount + 1}`;
      if (isLikelyTextFile(f) && f.size <= MAX_INLINE_TEXT_FILE_BYTES) {
        const textContent = await readAsText(f);
        fileCount += 1;
        files.push({
          id: makeAttachmentId("file"),
          name,
          mimeType: rawMime || "text/plain",
          size: f.size,
          textContent,
        });
      } else {
        const dataUrl = await readAsDataUrl(f);
        const parsed = stripDataUrl(dataUrl);
        if (!parsed.base64) continue;
        fileCount += 1;
        files.push({
          id: makeAttachmentId("file"),
          name,
          mimeType: rawMime || parsed.mimeType || "application/octet-stream",
          size: f.size,
          base64Data: parsed.base64,
        });
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return { images, files, errors };
}

export function extractFilesFromDataTransfer(
  transfer: BrowserClipboardDataLike | undefined | null,
): BrowserFileLike[] {
  if (!transfer) return [];
  const out: BrowserFileLike[] = [];
  if (transfer.items && transfer.items.length > 0) {
    for (let i = 0; i < transfer.items.length; i++) {
      const item = transfer.items[i];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile?.();
      if (file) out.push(file);
    }
  }
  if (out.length === 0 && transfer.files && transfer.files.length > 0) {
    for (let i = 0; i < transfer.files.length; i++) {
      const file = transfer.files[i];
      if (file) out.push(file);
    }
  }
  return out;
}

export function hasFileDragPayload(event: BrowserDragEventLike | undefined | null): boolean {
  const types = event?.dataTransfer?.types;
  if (!types) return false;
  for (let i = 0; i < types.length; i++) {
    if (types[i] === "Files") return true;
  }
  return false;
}

export function openWebFilePicker(options?: {
  accept?: string;
  multiple?: boolean;
}): Promise<BrowserFileLike[]> {
  return new Promise((resolve) => {
    const doc = (globalThis as unknown as { document?: BrowserDocumentLike }).document;
    if (!doc) {
      resolve([]);
      return;
    }
    const input = doc.createElement("input");
    input.type = "file";
    input.multiple = options?.multiple ?? true;
    input.accept = options?.accept ?? "";
    input.style.position = "fixed";
    input.style.left = "-9999px";
    input.style.opacity = "0";
    let settled = false;
    const finish = (list: BrowserFileLike[]) => {
      if (settled) return;
      settled = true;
      input.remove?.();
      resolve(list);
    };
    input.onchange = () => {
      const picked: BrowserFileLike[] = [];
      const fl = input.files;
      if (fl) {
        for (let i = 0; i < fl.length; i++) {
          const item = fl[i];
          if (item) picked.push(item);
        }
      }
      finish(picked);
    };
    doc.body?.appendChild(input);
    input.click();
  });
}

export function triggerWebJsonDownload(fileName: string, jsonText: string): boolean {
  const g = globalThis as unknown as {
    document?: {
      createElement(tag: string): {
        href: string;
        download: string;
        style: Record<string, string>;
        click(): void;
        remove?: () => void;
      };
      body?: { appendChild(node: unknown): void };
    };
    Blob?: new (parts: string[], opts: { type: string }) => unknown;
    URL?: {
      createObjectURL(blob: unknown): string;
      revokeObjectURL(url: string): void;
    };
  };
  if (!g.document || !g.Blob || !g.URL) return false;
  try {
    const blob = new g.Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = g.URL.createObjectURL(blob);
    const a = g.document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.position = "fixed";
    a.style.left = "-9999px";
    g.document.body?.appendChild(a);
    a.click();
    a.remove?.();
    setTimeout(() => g.URL?.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

export function buildComposerAttachmentsPayload(
  images: readonly DraftImageAttachment[],
  files: readonly DraftFileAttachment[],
): ComposerAttachmentsPayload | undefined {
  if (images.length === 0 && files.length === 0) return undefined;
  return {
    ...(images.length > 0
      ? {
          images: images.map((img) => ({
            name: img.name,
            mimeType: img.mimeType,
            data: img.data,
            size: img.size,
          })),
          previewImages: images.map((img) => ({
            id: img.id,
            name: img.name,
            previewUri: img.previewUri,
          })),
        }
      : {}),
    ...(files.length > 0
      ? {
          files: files.map((f) => ({
            name: f.name,
            mimeType: f.mimeType,
            size: f.size,
            ...(f.textContent !== undefined ? { textContent: f.textContent } : {}),
            ...(f.base64Data !== undefined ? { base64Data: f.base64Data } : {}),
          })),
          fileNames: files.map((f) => f.name),
        }
      : {}),
  };
}
