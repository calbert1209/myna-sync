import { strict as assert } from "node:assert";
import {
  compileGlobToRegex,
  compilePathPattern,
  normalizeFilterPath,
  validatePathPatterns,
} from "../src/pathFilter";
import { checkIsSkipItemOrNotByName } from "../src/sync";

describe("Glob & Regex Path Filtering (#19)", () => {
  it("normalizes Windows backslashes and leading ./", () => {
    assert.equal(normalizeFilterPath("drafts\\wip.md"), "drafts/wip.md");
    assert.equal(normalizeFilterPath("./Archive\\old.md"), "Archive/old.md");
  });

  it("matches .gitignore-style globs (*, **, ?, trailing /, leading /, # comments)", () => {
    const pdfRe = compileGlobToRegex("*.pdf");
    assert.equal(pdfRe.test("doc.pdf"), true);
    assert.equal(pdfRe.test("sub/doc.pdf"), true);
    assert.equal(pdfRe.test("doc.md"), false);

    const draftsRe = compileGlobToRegex("drafts/**");
    assert.equal(draftsRe.test("drafts/wip.md"), true);
    assert.equal(draftsRe.test("drafts/nested/a.md"), true);
    assert.equal(draftsRe.test("other/drafts/wip.md"), false);

    const dirRe = compileGlobToRegex("temp/");
    assert.equal(dirRe.test("temp/"), true);
    assert.equal(dirRe.test("temp/a.md"), true);
    assert.equal(dirRe.test("sub/temp/a.md"), true);

    const anchoredDirRe = compileGlobToRegex("/temp/");
    assert.equal(anchoredDirRe.test("temp/a.md"), true);
    assert.equal(anchoredDirRe.test("sub/temp/a.md"), false);

    const qRe = compileGlobToRegex("note-?.md");
    assert.equal(qRe.test("note-1.md"), true);
    assert.equal(qRe.test("note-12.md"), false);

    assert.equal(
      compilePathPattern("# comment line", "glob").isCommentOrEmpty,
      true
    );
  });

  it("handles Unicode (CJK, emoji) and Windows backslashes in glob matching", () => {
    const res1 = checkIsSkipItemOrNotByName(
      "notes/日本語.md",
      false,
      ".obsidian",
      ["notes/*.md"],
      [],
      "glob"
    );
    assert.equal(res1.finalIsIgnored, true);

    const resEmoji = checkIsSkipItemOrNotByName(
      "Inbox/🔥-idea.md",
      false,
      ".obsidian",
      ["Inbox\\*.md"],
      [],
      "glob"
    );
    assert.equal(resEmoji.finalIsIgnored, true);
  });

  it("supports explicit re: prefix in glob mode and legacy regex mode", () => {
    const resExplicit = checkIsSkipItemOrNotByName(
      "Journal/2026/entry.md",
      false,
      ".obsidian",
      ["re:^Journal/\\d{4}/.*\\.md$"],
      [],
      "glob"
    );
    assert.equal(resExplicit.finalIsIgnored, true);

    const resLegacy = checkIsSkipItemOrNotByName(
      "Archive/old.md",
      false,
      ".obsidian",
      ["^Archive/.*"],
      [],
      "regex"
    );
    assert.equal(resLegacy.finalIsIgnored, true);
  });

  it("validates malformed patterns without throwing during checkIsSkipItemOrNotByName", () => {
    const errsGlob = validatePathPatterns(["[unclosed", "re:[bad("], "glob");
    assert.equal(errsGlob.length, 2);
    assert.equal(errsGlob[0]?.line, 1);
    assert.equal(errsGlob[1]?.line, 2);

    const errsRegex = validatePathPatterns(["[unclosed"], "regex");
    assert.equal(errsRegex.length, 1);

    // Must not throw during sync evaluation
    const res = checkIsSkipItemOrNotByName(
      "keep.md",
      false,
      ".obsidian",
      ["[unclosed", "re:[bad("],
      [],
      "glob"
    );
    assert.equal(res.finalIsIgnored, false);
  });
});
