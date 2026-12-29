/**
 * Builds what the pages load from plugin/web/vendor, so nothing comes from a CDN:
 * - excalidraw: Excalidraw (in English), React and the Mermaid import as browser modules, with Excalidraw's styles
 *   and fonts (all but the large CJK one), for the canvas;
 * - three: three.js with its orbit controls, a studio light and the glTF, OBJ and STL loaders, for the
 *   3D view.
 *
 * And THIRD_PARTY_NOTICES.md at the plugin's root: every package that ends up in those files, with its license
 * text, and the fonts' notices.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "../plugin/web/vendor");
const out = join(web, "excalidraw");
const three = join(web, "three");
const modules = join(here, "node_modules");
const dist = join(modules, "@excalidraw/excalidraw/dist/prod");

rmSync(out, { recursive: true, force: true });
rmSync(three, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// The canvas is in English: its page never sets Excalidraw's `langCode`. Every other translation resolves to the English
// one, so none is written, and a language asked for all the same would show in English.
const locales = join(dist, "locales");
const english = readdirSync(locales).filter((name) => /^en-[A-Z0-9]+\.js$/.test(name));
if (english.length !== 1) throw new Error(`Excalidraw's English texts not found in ${locales}. Check what the package carries now.`);
const translations = new Set(readdirSync(locales).filter((name) => /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?-[A-Z0-9]{8}\.js$/.test(name) && name !== english[0]));
const left = new Set();
const englishOnly = {
	name: "english-only",
	setup(build) {
		build.onResolve({ filter: /\/locales\/[^/]+\.js$/ }, ({ path }) => {
			if (!translations.has(basename(path))) return undefined;
			left.add(basename(path));
			return { path: join(locales, english[0]) };
		});
	},
};

const result = await build({
	entryPoints: { excalidraw: join(here, "excalidraw-entry.js"), mermaid: join(here, "mermaid-entry.js") },
	bundle: true,
	splitting: true,
	format: "esm",
	platform: "browser",
	target: "es2020",
	minify: true,
	conditions: ["production"],
	define: { "process.env.NODE_ENV": '"production"', "process.env.IS_PREACT": '"false"' },
	chunkNames: "chunks/[name]-[hash]",
	outdir: out,
	metafile: true,
	logLevel: "warning",
	plugins: [englishOnly],
});
if (left.size < 50) throw new Error(`Only ${left.size} of Excalidraw's translations were left out. Check how the package loads them now.`);

// Excalidraw's package carries its own app's settings: its Firebase project and key, and its sharing, AI and
// collaboration backends. The package reads only the two library addresses, so the rest are emptied here: the plugin
// ships no key, and no address it never calls. A setting that's gone, or a key that's still there, stops the build,
// so an Excalidraw update can't bring one back unnoticed.
const UNREAD_SETTINGS = [
	"VITE_APP_BACKEND_V2_GET_URL",
	"VITE_APP_BACKEND_V2_POST_URL",
	"VITE_APP_PLUS_LP",
	"VITE_APP_PLUS_APP",
	"VITE_APP_AI_BACKEND",
	"VITE_APP_WS_SERVER_URL",
	"VITE_APP_FIREBASE_CONFIG",
	"VITE_APP_PLUS_EXPORT_PUBLIC_KEY",
];
const built = readdirSync(out, { recursive: true })
	.filter((name) => String(name).endsWith(".js"))
	.map((name) => join(out, String(name)));
const emptied = new Set();
for (const file of built) {
	const text = readFileSync(file, "utf8");
	let next = text;
	for (const setting of UNREAD_SETTINGS) {
		// The setting as the bundle writes it: its name, a colon, and one string in any of the three quotes.
		const written = new RegExp(`\\b${setting}:(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)`, "g");
		next = next.replace(written, () => {
			emptied.add(setting);
			return `${setting}:""`;
		});
	}
	if (next !== text) writeFileSync(file, next);
}
const kept = UNREAD_SETTINGS.filter((setting) => !emptied.has(setting));
if (kept.length) throw new Error(`Excalidraw's settings changed: ${kept.join(", ")} not found to empty. Check what the package carries now.`);
for (const file of built) {
	const text = readFileSync(file, "utf8");
	const read = UNREAD_SETTINGS.find((setting) => text.replaceAll(`${setting}:""`, "").includes(setting));
	if (read) throw new Error(`${file} reads ${read}, which this build empties: take it off the list, or see what reads it.`);
	if (/AIza[0-9A-Za-z_-]{30,}/.test(text)) throw new Error(`${file} still carries a Google API key.`);
}

cpSync(join(dist, "index.css"), join(out, "excalidraw.css"));
const fonts = JSON.parse(readFileSync(join(here, "fonts.json"), "utf8"));
for (const font of readdirSync(join(dist, "fonts"))) {
	if (font === "Xiaolai") continue;
	cpSync(join(dist, "fonts", font), join(out, "fonts", font), { recursive: true });
}

// three.js as one browser module: nothing else is bundled with it.
await build({
	entryPoints: { three: join(here, "three-entry.js") },
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2020",
	minify: true,
	outdir: three,
	logLevel: "warning",
});

// --- The notices --------------------------------------------------------------------------------------------------

const LICENSE_FILES = /^(licen[cs]e|copying)(\.(md|txt|mit))?$/i;

/** A package's folder in node_modules, by name, from a path inside it. */
const packageOf = (input) => {
	const match = /^(.*node_modules\/)((?:@[^/]+\/)?[^/]+)\//.exec(input);
	return match ? { name: match[2], dir: join(here, match[1], match[2]) } : null;
};

const authorOf = (pkg) => {
	const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
	if (author) return author.replace(/\s*<[^>]*>|\s*\([^)]*\)/g, "").trim();
	const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
	const owner = /github(?:\.com)?[:/]([^/]+)/.exec(repo ?? "")?.[1];
	return owner ? `${owner} and contributors` : `the ${pkg.name} authors`;
};

const MIT = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

/** Copyright lines for packages published without their license file, as their repositories state them. */
const HOLDERS = [
	[/^@excalidraw\/excalidraw$/, "2020 Excalidraw"],
	[/^@radix-ui\//, "2022 WorkOS"],
];

/** A package's license text: its own file, else the standard text for its license with its author's name. */
const licenseText = (dir, pkg) => {
	const file = existsSync(dir) ? readdirSync(dir).find((name) => LICENSE_FILES.test(name)) : null;
	// With Unix line ends whatever the package ships, so a rebuild writes the same notices.
	if (file) return readFileSync(join(dir, file), "utf8").replace(/\r\n?/g, "\n").trim();
	const license = typeof pkg.license === "string" ? pkg.license : (pkg.licenses?.[0]?.type ?? "");
	const holder = HOLDERS.find(([pattern]) => pattern.test(pkg.name))?.[1];
	if (/^MIT$/i.test(license) || license === "") return MIT(holder ?? authorOf(pkg));
	return `${license}. Copyright (c) ${authorOf(pkg)}. The full text of this license is at https://spdx.org/licenses/${license}.html`;
};

const seen = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
	const found = packageOf(input);
	if (!found || seen.has(found.name)) continue;
	const pkg = JSON.parse(readFileSync(join(found.dir, "package.json"), "utf8"));
	seen.set(found.name, { name: found.name, version: pkg.version, license: pkg.license ?? pkg.licenses?.[0]?.type ?? "MIT", text: licenseText(found.dir, pkg) });
}
const threePackage = JSON.parse(readFileSync(join(modules, "three/package.json"), "utf8"));
const bundled = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
const ofl = readFileSync(join(here, "licenses/OFL-1.1.txt"), "utf8");
const oflText = ofl.slice(Math.max(0, ofl.indexOf("SIL OPEN FONT LICENSE"))).trim();

const section = ({ name, version, license, text }) => `### ${name} ${version} (${license})\n\n\`\`\`\n${text}\n\`\`\``;
const notices = `# Third-party notices

ContextPen includes the software and fonts below, each under its own license. The license texts follow, as their
authors publish them.

- The canvas (\`web/vendor/excalidraw\`) is Excalidraw with its dependencies, bundled.
- The 3D view (\`web/vendor/three\`) is three.js, with its orbit controls, studio light and loaders.
- The ink outline in \`web/engine.js\` is a port of perfect-freehand (MIT); its license is under its name below.

## Fonts (in \`web/vendor/excalidraw/fonts\`)

The fonts are distributed unmodified, as Excalidraw ships them, and aren't sold on their own.

${fonts.map((font) => `- **${font.font}** (${font.license}): ${font.notice}`).join("\n")}

\`\`\`
${oflText}
\`\`\`
${fonts
	.filter((font) => font.license === "MIT")
	.map((font) => `\n${font.font} is under the MIT license:\n\n\`\`\`\n${MIT(font.notice.replace(/^Copyright \(c\) /, "").replace(/\.$/, ""))}\n\`\`\`\n`)
	.join("")}
## Software bundled into \`web/vendor/excalidraw\`

${bundled.map(section).join("\n\n")}

## Software in \`web/vendor/three\`

${section({ name: "three", version: threePackage.version, license: threePackage.license, text: readFileSync(join(modules, "three/LICENSE"), "utf8").trim() })}
`;
writeFileSync(join(here, "../plugin/THIRD_PARTY_NOTICES.md"), notices);
console.log(`Built ${out} and ${three}; ${bundled.length + 1} packages and ${fonts.length} fonts in THIRD_PARTY_NOTICES.md`);
