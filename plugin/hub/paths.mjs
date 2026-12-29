/**
 * Where ContextPen keeps what it keeps. Claude Code gives each plugin a data folder, `${CLAUDE_PLUGIN_DATA}`
 * (~/.claude/plugins/data/<plugin>-<marketplace>/), kept across updates and deleted when the plugin is
 * uninstalled. Hooks get it in their environment; a command Claude runs in Bash doesn't, so it's worked out
 * here from where the plugin is installed, the way Claude Code names it.
 */
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

/** The plugin's own folder: the one holding .claude-plugin/plugin.json. */
export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const manifest = (() => {
	try {
		return JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8"));
	} catch {
		return {};
	}
})();

export const PLUGIN_NAME = manifest.name ?? "contextpen";
export const VERSION = manifest.version ?? "0.0.0";

/** A plugin id as Claude Code turns it into a folder name: anything but letters, digits, _ and - becomes -. */
const folderOf = (id) => id.replace(/[^A-Za-z0-9_-]/g, "-");

/**
 * The data folder, in this order:
 * - `CONTEXTPEN_HOME`, when set;
 * - `CLAUDE_PLUGIN_DATA`, which hooks and MCP servers get;
 * - worked out from an installed copy (<plugins>/cache/<marketplace>/<plugin>/<version>);
 * - for a copy loaded in place (--plugin-dir, a checkout), the folder Claude Code uses for `<name>@inline`.
 */
export const dataHome = (env = process.env, root = PLUGIN_ROOT) => {
	if (env.CONTEXTPEN_HOME) return resolve(env.CONTEXTPEN_HOME);
	if (env.CLAUDE_PLUGIN_DATA) return resolve(env.CLAUDE_PLUGIN_DATA);
	const parts = resolve(root).split(sep);
	const cache = parts.lastIndexOf("cache");
	if (cache > 0 && parts.length - cache === 4) {
		const plugins = parts.slice(0, cache).join(sep) || sep;
		const [marketplace, plugin] = parts.slice(cache + 1, cache + 3);
		return join(plugins, "data", folderOf(`${plugin}@${marketplace}`));
	}
	const plugins = env.CLAUDE_CODE_PLUGIN_CACHE_DIR ? resolve(env.CLAUDE_CODE_PLUGIN_CACHE_DIR) : join(env.HOME || homedir(), ".claude", "plugins");
	return join(plugins, "data", folderOf(`${PLUGIN_NAME}@inline`));
};

/** Where it kept things when it was called Inkwell, before it used the plugin's data folder: one state.json. */
export const LEGACY_HOME = join(homedir(), ".inkwell");

/**
 * The data folder the plugin had when it was called Inkwell, beside its own (inkwell-<marketplace>), when there is
 * one to look for: its boards move here once.
 */
export const earlierHomeOf = (home) => {
	const name = basename(home);
	const prefix = `${PLUGIN_NAME}-`;
	return name.startsWith(prefix) ? join(dirname(home), `inkwell-${name.slice(prefix.length)}`) : null;
};

/** The hub's Unix socket: in the data folder, or under the temp folder when that path would be too long for one. */
export const socketPathFor = (home) => {
	const path = join(home, "hub.sock");
	if (Buffer.byteLength(path) < 100) return path;
	return join(tmpdir(), `contextpen-${createHash("sha256").update(home).digest("hex").slice(0, 12)}.sock`);
};

export const DEFAULT_PORT = 4710;

/** How the hub is named in its health answer, so a client knows it reached ContextPen and not something else. */
export const SERVICE = "contextpen-hub";

export const displayHome = (home) => (home.startsWith(homedir()) ? `~${home.slice(homedir().length)}` : home);

export const isInside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

