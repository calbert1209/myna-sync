import { strict as assert } from "node:assert";
import {
  isMeteredConnection,
  isNetworkInformationSupported,
  shouldSkipSyncForPauseOrMetered,
} from "../src/networkGuard";

describe("Pause/Resume & Metered Network Guard (#20)", () => {
  it("treats undefined/null navigator.connection (iOS WKWebView) as non-metered without throwing", () => {
    assert.deepEqual(isMeteredConnection(undefined), { metered: false });
    assert.deepEqual(isMeteredConnection(null), { metered: false });
    assert.equal(isNetworkInformationSupported({}), false);
    assert.equal(
      isNetworkInformationSupported({ connection: undefined }),
      false
    );
    assert.equal(
      isNetworkInformationSupported({ connection: { type: "wifi" } }),
      true
    );
  });

  it("detects cellular type and saveData as metered", () => {
    const cellular = isMeteredConnection({ type: "cellular" });
    assert.equal(cellular.metered, true);
    assert.ok(cellular.reason?.includes("Cellular"));

    const saveData = isMeteredConnection({ type: "wifi", saveData: true });
    assert.equal(saveData.metered, true);
    assert.ok(saveData.reason?.includes("Data Saver"));

    assert.deepEqual(isMeteredConnection({ type: "wifi", saveData: false }), {
      metered: false,
    });
  });

  it("skips auto and auto_once_init when paused or metered, but never skips manual or dry", () => {
    assert.deepEqual(
      shouldSkipSyncForPauseOrMetered("auto", true, false, undefined),
      { skip: true, reason: "paused" }
    );
    assert.deepEqual(
      shouldSkipSyncForPauseOrMetered("auto_once_init", true, false, undefined),
      { skip: true, reason: "paused" }
    );
    assert.deepEqual(
      shouldSkipSyncForPauseOrMetered("manual", true, true, {
        type: "cellular",
        saveData: true,
      }),
      { skip: false }
    );
    assert.deepEqual(
      shouldSkipSyncForPauseOrMetered("dry", true, true, {
        type: "cellular",
        saveData: true,
      }),
      { skip: false }
    );

    const meteredSkip = shouldSkipSyncForPauseOrMetered("auto", false, true, {
      type: "cellular",
    });
    assert.equal(meteredSkip.skip, true);
    assert.equal(meteredSkip.reason, "metered");

    // When navigator.connection is undefined on iOS, pauseOnMeteredNetwork must not block sync
    assert.deepEqual(
      shouldSkipSyncForPauseOrMetered("auto", false, true, undefined),
      { skip: false }
    );
  });
});
