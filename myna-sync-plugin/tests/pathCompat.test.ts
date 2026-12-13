import { strict as assert } from "assert";
import Module from "module";

const obsidianStub = {
  Platform: {
    isWin: false,
    isMacOS: false,
    isIosApp: false,
    isAndroidApp: false,
    isMobile: false,
    isDesktop: true,
    isDesktopApp: true,
  },
};

describe("pathCompat", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let validateRemotePathForPlatform: typeof import("../src/pathCompat").validateRemotePathForPlatform;
  let findCaseCollisions: typeof import("../src/pathCompat").findCaseCollisions;

  before(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    origLoad = mod._load;
    mod._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === "obsidian") {
        return obsidianStub;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    ({
      validateRemotePathForPlatform,
      findCaseCollisions,
    } = require("../src/pathCompat"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
  });

  describe("validateRemotePathForPlatform", () => {
    const winPlatform = { isWin: true, isMacOS: false, isIosApp: false };
    const macPlatform = { isWin: false, isMacOS: true, isIosApp: false };

    it("detects Windows-forbidden characters, reserved device names, and trailing spaces/dots", () => {
      assert.ok(
        validateRemotePathForPlatform("Notes/2026: Plan.md", winPlatform)
      );
      assert.ok(validateRemotePathForPlatform("a|b.md", winPlatform));
      assert.ok(validateRemotePathForPlatform("what?.md", winPlatform));
      assert.ok(validateRemotePathForPlatform("star*.md", winPlatform));
      assert.ok(validateRemotePathForPlatform("dir/<tag>.md", winPlatform));
      assert.ok(validateRemotePathForPlatform('quote".md', winPlatform));
      assert.ok(validateRemotePathForPlatform("Folder/CON.md", winPlatform));
      assert.ok(validateRemotePathForPlatform("Folder/nul", winPlatform));
      assert.ok(validateRemotePathForPlatform("COM1.txt", winPlatform));
      assert.ok(validateRemotePathForPlatform("LPT9", winPlatform));
      assert.ok(
        validateRemotePathForPlatform("trailing /note.md", winPlatform)
      );
      assert.ok(validateRemotePathForPlatform("note.", winPlatform));

      assert.equal(
        validateRemotePathForPlatform("Folder/Valid-Note_1.md", winPlatform),
        null
      );
      assert.equal(
        validateRemotePathForPlatform("Folder/console.md", winPlatform),
        null
      );
    });

    it("allows Windows-only invalid characters on non-Windows platforms", () => {
      assert.equal(
        validateRemotePathForPlatform("Notes/2026: Plan.md", macPlatform),
        null
      );
      assert.equal(
        validateRemotePathForPlatform("Folder/CON.md", macPlatform),
        null
      );
      assert.equal(validateRemotePathForPlatform("note.", macPlatform), null);
    });
  });

  describe("findCaseCollisions", () => {
    const macPlatform = { isWin: false, isMacOS: true, isIosApp: false };
    const winPlatform = { isWin: true, isMacOS: false, isIosApp: false };
    const iosPlatform = { isWin: false, isMacOS: false, isIosApp: true };
    const linuxPlatform = { isWin: false, isMacOS: false, isIosApp: false };

    it("detects colliding case-folded paths on macOS, Windows, and iOS", () => {
      const paths = ["Folder/Note.md", "folder/note.md", "Unique.md"];
      for (const plat of [macPlatform, winPlatform, iosPlatform]) {
        const collisions = findCaseCollisions(paths, plat);
        assert.equal(collisions.has("Folder/Note.md"), true);
        assert.equal(collisions.has("folder/note.md"), true);
        assert.equal(collisions.has("Unique.md"), false);
      }
    });

    it("does not flag case differences on case-sensitive platforms (Linux)", () => {
      const paths = ["Folder/Note.md", "folder/note.md"];
      const collisions = findCaseCollisions(paths, linuxPlatform);
      assert.equal(collisions.size, 0);
    });
  });
});
