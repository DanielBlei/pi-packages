/** The mode keys custom dialogs match follow the keys bound at load (`modeShortcuts`). Run: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isModeShortcut, setModeShortcutKeys } from "../../extensions/keeper/pure.ts";
import { DEFAULT_MODE_SHORTCUTS } from "../../extensions/config.ts";

test("isModeShortcut matches the bound keys only", () => {
	try {
		assert.equal(isModeShortcut("\x1bm"), true, "Alt+M by default");
		setModeShortcutKeys(["alt+k", "f6"]);
		assert.equal(isModeShortcut("\x1bk"), true, "Alt+K once bound");
		assert.equal(isModeShortcut("\x1b[17~"), true, "F6");
		assert.equal(isModeShortcut("\x1bm"), false, "Alt+M no longer");
	} finally {
		setModeShortcutKeys(DEFAULT_MODE_SHORTCUTS);
	}
});
