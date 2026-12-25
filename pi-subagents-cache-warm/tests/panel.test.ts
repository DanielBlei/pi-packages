// The settings panel, driven through a stub host: the component pi-tui builds,
// its footer, the value it re-reads after a change, and the width it respects.

import assert from "node:assert/strict";
import test from "node:test";
import { settingsPanel, type PanelOptions, type PanelResult } from "../extensions/panel.ts";

const ENTER = "\r";
const ESC = "\x1b";

/** A host whose `ui.custom` runs the factory at once and keeps the component. */
function open(options: PanelOptions) {
	let component: any;
	let closed = false;
	let resolves = 0;
	let renders = 0;
	const ctx = {
		ui: {
			custom: (factory: any) =>
				new Promise<void>((resolve) => {
					const tui = { requestRender: () => (renders += 1) };
					const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
					component = factory(tui, theme, {}, () => {
						closed = true;
						resolves += 1;
						resolve();
					});
				}),
		},
	} as any;
	const done = settingsPanel(ctx, "pi-subagents-cache-warm settings", options);
	return {
		done,
		renders: () => renders,
		closed: () => closed,
		resolves: () => resolves,
		frame: (width = 120): string[] => component.render(width),
		key: (data: string) => component.handleInput(data),
		invalidate: () => component.invalidate(),
	};
}

function options(apply: (id: string, value: string) => PanelResult) {
	const values: Record<string, string> = { mode: "on" };
	const applied: [string, string][] = [];
	const panel: PanelOptions = {
		rows: () => [{ id: "mode", label: "Mode", description: "subagents: while a run is active", values: ["subagents", "on", "off"] }],
		currentValue: (id) => values[id],
		apply: (id, value) => {
			applied.push([id, value]);
			const result = apply(id, value);
			if (!result.warning) values[id] = value;
			return result;
		},
	};
	return { panel, applied };
}

test("renders the title, the row and the footer hint", () => {
	const { panel } = options(() => ({ message: "Saved" }));
	const host = open(panel);
	const frame = host.frame();
	assert.match(frame[0], /pi-subagents-cache-warm settings/);
	assert.ok(
		frame.some((line) => /Mode/.test(line) && /on/.test(line)),
		frame.join("\n"),
	);
	assert.match(frame.at(-1) ?? "", /Saved as soon as you change a value\./);
	assert.equal(host.closed(), false);
});

test("a change applies at once, re-reads the row and shows the saved text", () => {
	const { panel, applied } = options(() => ({ message: "Saved mode off" }));
	const host = open(panel);
	const before = host.renders();
	host.key(ENTER);
	assert.deepEqual(applied, [["mode", "off"]]);
	assert.match(host.frame().at(-1) ?? "", /Saved mode off/);
	assert.ok(
		host.frame().some((line) => /Mode/.test(line) && /off/.test(line)),
		"the row shows the saved value",
	);
	assert.ok(host.renders() > before, "the host was asked to redraw");
});

test("a warning replaces the footer text and the row keeps the old value", () => {
	const { panel } = options(() => ({ message: "Could not save /tmp/x.json", warning: true }));
	const host = open(panel);
	host.key(ENTER);
	assert.match(host.frame().at(-1) ?? "", /Could not save \/tmp\/x\.json/);
	assert.ok(
		host.frame().some((line) => /Mode/.test(line) && /on/.test(line)),
		"a rejected value snaps back",
	);
});

test("escape closes the panel once, and a second escape resolves nothing again", async () => {
	const { panel } = options(() => ({ message: "Saved" }));
	const host = open(panel);
	host.key(ESC);
	assert.equal(host.closed(), true);
	host.key(ESC);
	assert.equal(host.resolves(), 1, "the close guard keeps the second escape from closing twice");
	host.invalidate();
	await host.done;
});

test("every line fits the width the host gives", () => {
	const { panel } = options(() => ({ message: "Saved" }));
	const host = open(panel);
	for (const width of [20, 40]) {
		for (const line of host.frame(width)) {
			const visible = line.replace(/\x1b\[[0-9;]*m/g, "").length;
			assert.ok(visible <= width, `${visible} > ${width}: ${line}`);
		}
	}
});
