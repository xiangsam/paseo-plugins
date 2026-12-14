import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildFinalPromptWithAttachments,
  persistUploadedFiles,
  persistUploadedImages,
  readMessageImages,
  recordMessageImages,
  validateAndNormalizeImages,
} from "../server/attachments";
import {
  buildChatFeedBlocks,
  extractAttachedFilesFromUserMessage,
  resolveUserBlockImages,
} from "../shared/activity-summary";

describe("Composer attachments & user image timeline extraction", () => {
  it("normalizes image data URLs and rejects unsupported MIME types", () => {
    const out = validateAndNormalizeImages([
      {
        name: "shot.jpg",
        mimeType: "image/jpg",
        data: "data:image/jpeg;base64,aGVsbG8=",
      },
      {
        name: "pic.png",
        mimeType: "image/png",
        data: "iVBORw0KGgo=",
      },
    ]);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { data: "aGVsbG8=", mimeType: "image/jpeg" });
    assert.deepEqual(out[1], { data: "iVBORw0KGgo=", mimeType: "image/png" });

    assert.throws(
      () =>
        validateAndNormalizeImages([
          { name: "bad.svg", mimeType: "image/svg+xml", data: "PHN2Zz4=" },
        ]),
      /Unsupported image type/,
    );
  });

  it("persists text and binary file uploads and builds prompt with clickable links", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-attach-"));
    try {
      const persisted = await persistUploadedFiles(
        [
          {
            name: "notes.md",
            mimeType: "text/markdown",
            size: 32,
            textContent: "# Hello\n```ts\nconst x = 1;\n```",
          },
          {
            name: "archive.bin",
            mimeType: "application/octet-stream",
            size: 5,
            base64Data: Buffer.from("hello").toString("base64"),
          },
        ],
        tmpDir,
      );

      assert.equal(persisted.length, 2);
      assert.ok(persisted[0]!.savedPath.startsWith(path.join(tmpDir, "uploads")));
      const savedText = await fs.readFile(persisted[0]!.savedPath, "utf8");
      assert.equal(savedText, "# Hello\n```ts\nconst x = 1;\n```");

      const prompt = buildFinalPromptWithAttachments("Review these", 1, persisted);
      assert.match(prompt, /^Review these/);
      assert.match(prompt, /\[notes\.md\]\(file:\/\//);
      // Uses ~~~~ fence because the markdown file itself contains ```
      assert.match(prompt, /~~~~md/);
      assert.match(prompt, /\[archive\.bin\]\(file:\/\//);

      const imageOnlyPrompt = buildFinalPromptWithAttachments("", 2, []);
      assert.equal(imageOnlyPrompt, "[Attached 2 images]");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves user_message.images refs in buildChatFeedBlocks", () => {
    const blocks = buildChatFeedBlocks([
      {
        seqStart: 1,
        item: {
          type: "user_message",
          text: "Check this screenshot",
          images: [
            {
              id: "img-1",
              fileName: "screen.png",
              mimeType: "image/png",
              size: 12345,
              path: "/tmp/screen.png",
            },
          ],
        },
      },
    ]);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]!.kind, "user");
    if (blocks[0]!.kind === "user") {
      assert.equal(blocks[0]!.images?.length, 1);
      assert.equal(blocks[0]!.images?.[0]?.path, "/tmp/screen.png");
      assert.equal(blocks[0]!.images?.[0]?.fileName, "screen.png");
    }
  });

  it("persists uploaded images + message-images.json and resolves them across messageId and text/timestamp fallback", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-img-manifest-"));
    try {
      const { normalized, persisted } = await persistUploadedImages(
        [
          {
            name: "bug.png",
            mimeType: "image/png",
            data: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
        tmpDir,
      );
      assert.equal(normalized.length, 1);
      assert.equal(persisted.length, 1);
      assert.ok(persisted[0]!.path.endsWith("bug.png"));

      const sentAtMs = 1_797_228_200_000;
      await recordMessageImages(
        {
          agentId: "agent-dir",
          messageId: "msg-123",
          text: "Check this bug",
          sentAtMs,
          images: persisted,
        },
        tmpDir,
      );

      const loaded = await readMessageImages(tmpDir);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]!.messageId, "msg-123");

      // 1. Matches by exact messageId even when Paseo timeline omits item.images
      const byId = resolveUserBlockImages(
        { text: "Check this bug", messageId: "msg-123" },
        "agent-dir",
        loaded,
      );
      assert.equal(byId?.length, 1);
      assert.equal(byId?.[0]?.path, persisted[0]!.path);

      // 2. Matches by agentId + text + timestamp fallback when messageId differs
      const byText = resolveUserBlockImages(
        { text: "Check this bug", timestampMs: sentAtMs + 4_000 },
        "agent-dir",
        loaded,
      );
      assert.equal(byText?.length, 1);
      assert.equal(byText?.[0]?.path, persisted[0]!.path);

      // 3. Does not cross-leak onto another thread
      const wrongThread = resolveUserBlockImages(
        { text: "Check this bug", timestampMs: sentAtMs + 4_000 },
        "agent-other",
        loaded,
      );
      assert.equal(wrongThread, undefined);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts attached file chips cleanly from user messages and avoids inlining huge text files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vesper-big-file-"));
    try {
      const largeHtml = `<!doctype html><html><body>${"x".repeat(12_000)}</body></html>`;
      const persisted = await persistUploadedFiles(
        [
          {
            name: "ip-demo-v2.html",
            mimeType: "text/html",
            size: largeHtml.length,
            textContent: largeHtml,
          },
        ],
        tmpDir,
      );
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0]!.inlineText, undefined);
      const savedOnDisk = await fs.readFile(persisted[0]!.savedPath, "utf8");
      assert.equal(savedOnDisk.length, largeHtml.length);

      const prompt = buildFinalPromptWithAttachments("可以参考一下这个页面", 0, persisted);
      assert.ok(!prompt.includes("<!doctype html>"));

      // Also strips legacy inline fenced preview dumps cleanly for older messages
      const legacyPrompt = [
        "可以参考一下这个前端全景理解演示页面",
        "",
        "---",
        "**Attached files (saved on Vesper host):**",
        "- [ip-demo-v2.html](file:///data/home/samrito/.paseo/personal-bot/uploads/1797229153819-2742f0-ip-demo-v2.html) (1.22 MB, text/html)",
        "```html",
        "<!doctype html>",
        "<html><body>huge dump</body></html>",
        "```",
      ].join("\n");

      const parsed = extractAttachedFilesFromUserMessage(legacyPrompt);
      assert.equal(parsed.body, "可以参考一下这个前端全景理解演示页面");
      assert.equal(parsed.files.length, 1);
      assert.equal(parsed.files[0]!.name, "ip-demo-v2.html");
      assert.equal(
        parsed.files[0]!.path,
        "/data/home/samrito/.paseo/personal-bot/uploads/1797229153819-2742f0-ip-demo-v2.html",
      );
      assert.equal(parsed.files[0]!.sizeLabel, "1.22 MB");
      assert.equal(parsed.files[0]!.mimeType, "text/html");

      // File-only message strips auto placeholder when chip is parsed
      const fileOnly = extractAttachedFilesFromUserMessage(
        buildFinalPromptWithAttachments("", 0, persisted),
      );
      assert.equal(fileOnly.body, "");
      assert.equal(fileOnly.files.length, 1);
      assert.equal(fileOnly.files[0]!.name, "ip-demo-v2.html");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
