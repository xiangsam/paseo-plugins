import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildFinalPromptWithAttachments,
  persistUploadedFiles,
  validateAndNormalizeImages,
} from "../server/attachments";
import { buildChatFeedBlocks } from "../shared/activity-summary";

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
});
