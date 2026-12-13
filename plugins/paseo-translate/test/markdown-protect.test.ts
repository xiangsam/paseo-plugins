import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  countCodeFenceDelimiters,
  detectIsMostlyChinese,
  maskInlineMarkdownTokens,
  resolveEffectiveTargetLang,
  restoreInlineMarkdownTokens,
  splitMarkdownIntoSafeChunks,
  translateMarkdownWithProtection,
} from "../shared/markdown-protect";

describe("Markdown format protection & chunking", () => {
  it("preserves fenced code blocks, inline code, links, headings, lists, blockquotes, and tables verbatim", async () => {
    const sample = [
      "## Summary",
      "",
      "> Checked `server/cache.ts` and [docs](https://example.com/a/b).",
      "",
      "- Step 1: Run `npm test` before pushing.",
      "- [x] Verify math $E = mc^2$ and URL https://paseo.sh/docs.",
      "",
      "| Module | Status |",
      "| --- | :---: |",
      "| `translator.ts` | Ready |",
      "",
      "```ts",
      "const keepVerbatim = 'do not translate code';",
      "console.log(keepVerbatim);",
      "```",
    ].join("\n");

    const translated = await translateMarkdownWithProtection(sample, async (batch) =>
      batch.map((line) => `[ZH] ${line}`),
    );

    assert.match(translated, /^## \[ZH\] Summary/m);
    assert.match(
      translated,
      /^> \[ZH\] Checked `server\/cache\.ts` and \[docs\]\(https:\/\/example\.com\/a\/b\)\./m,
    );
    assert.match(translated, /^- \[ZH\] Step 1: Run `npm test` before pushing\./m);
    assert.match(
      translated,
      /^- \[x\] \[ZH\] Verify math \$E = mc\^2\$ and URL https:\/\/paseo\.sh\/docs\./m,
    );
    assert.match(translated, /\| --- \| :---: \|/);
    assert.match(translated, /\| `translator\.ts` \| \[ZH\] Ready \|/);
    assert.match(translated, /const keepVerbatim = 'do not translate code';/);
    assert.equal(translated.includes("[ZH] const keepVerbatim"), false);
  });

  it("restores inline placeholders even when machine translation injects spaces around tokens", () => {
    const { masked, tokens } = maskInlineMarkdownTokens(
      "Use `npm run build` and see [Guide](https://paseo.sh/guide) with <kbd>Cmd+K</kbd>.",
    );
    assert.equal(tokens.length, 4);
    // Simulate MT injecting whitespace and lowercase inside placeholders
    const mutated = masked.replace(/@@PT(\d+)@@/g, "@ @ pt $1 @ @");
    const restored = restoreInlineMarkdownTokens(mutated, tokens);
    assert.equal(
      restored,
      "Use `npm run build` and see [Guide](https://paseo.sh/guide) with <kbd>Cmd+K</kbd>.",
    );
  });

  it("splits long Markdown into safe chunks without ever cutting inside a fenced code block", () => {
    const codeBlock = [
      "```python",
      ...Array.from({ length: 40 }, (_, i) => `x_${i} = ${i}`),
      "```",
    ].join("\n");
    const doc = [
      "Paragraph one ".repeat(30),
      "",
      codeBlock,
      "",
      "Paragraph two ".repeat(30),
    ].join("\n");

    const chunks = splitMarkdownIntoSafeChunks(doc, 600);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.equal(
        countCodeFenceDelimiters(chunk) % 2,
        0,
        "each chunk must keep balanced fenced code blocks",
      );
    }
    assert.equal(chunks.join("\n"), doc);
  });

  it("masks pathological long lines in linear time (no catastrophic backtracking)", () => {
    const hostile = [
      "<a" + " ".repeat(200_000) + "x",
      "[".repeat(200_000),
      "see [docs" + "[".repeat(100_000) + "](https://x)",
    ];
    const startedAt = Date.now();
    for (const line of hostile) maskInlineMarkdownTokens(line);
    // Previously ~5s each at this size (O(n^2)); linear versions finish in a few ms
    assert.ok(Date.now() - startedAt < 1_000, `masking took ${Date.now() - startedAt}ms`);

    // Semantics unchanged for normal inline HTML and links
    const { masked, tokens } = maskInlineMarkdownTokens(
      'Press <kbd>Cmd</kbd> or <a  href="x"  >go</a> then [a[b](u) and [Guide](https://g).',
    );
    assert.deepEqual(tokens, ["(u)", "(https://g)", "<kbd>", "</kbd>", '<a  href="x"  >', "</a>"]);
    assert.equal(
      restoreInlineMarkdownTokens(masked, tokens),
      'Press <kbd>Cmd</kbd> or <a  href="x"  >go</a> then [a[b](u) and [Guide](https://g).',
    );
    assert.match(masked, /\[a\[b\]@@PT\d+@@/);
  });

  it("detects dominant Chinese vs English prose ignoring code blocks", () => {
    const mostlyEn = "Refactored `译文` helper and verified `测试` edge cases in parser.";
    const mostlyZh = "已完成 `translator.ts` 重构并补充了全部单元测试，验证保格式翻译通过。";
    assert.equal(detectIsMostlyChinese(mostlyEn), false);
    assert.equal(detectIsMostlyChinese(mostlyZh), true);
    assert.equal(resolveEffectiveTargetLang("zh-CN", mostlyZh), "zh-CN");
    assert.equal(resolveEffectiveTargetLang("auto", mostlyZh), "en");
    assert.equal(resolveEffectiveTargetLang("auto", mostlyEn), "zh-CN");
  });
});
