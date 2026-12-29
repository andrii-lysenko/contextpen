/**
 * A fragment shader as the viewer plays it: a <canvas> that behaves enough like a <video> (currentTime, duration,
 * play, pause, playbackRate, and their events) for the viewer's timeline, marks, loops and snapshots to work on it
 * as they do on a video. Its time runs from 0 to its duration and round again.
 *
 * It takes a shader in Shadertoy's form, mainImage(out vec4 color, in vec2 coord) with iTime, iResolution, iMouse
 * and iFrame, or a plain one with its own main(), given u_time, u_resolution and u_mouse (The Book of Shaders'
 * names) or iTime and the rest, in GLSL ES 1.00 or 3.00. Textures (iChannel0…) aren't there.
 *
 * A uniform with a comment after it is a control the person can move:
 *   uniform float u_glow;   // 0, 2, 1        (from, to, and where it starts)
 *   uniform vec3 u_tint;    // color #ff8a3d
 *   uniform bool u_grain;   // on
 */

const VERTEX = {
	3: "#version 300 es\nin vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }",
	1: "attribute vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }",
};

/** The time, size and pointer each shader may ask for, by every name it might use. */
const BUILT_IN = new Set(["iTime", "iTimeDelta", "iFrame", "iFrameRate", "iResolution", "iMouse", "iDate", "u_time", "u_resolution", "u_mouse", "u_frame", "time", "resolution", "mouse"]);

/** What Shadertoy gives every shader, which a shader in its form uses without declaring. */
const SHADERTOY_UNIFORMS = [
	["vec3", "iResolution"],
	["float", "iTime"],
	["float", "iTimeDelta"],
	["float", "iFrameRate"],
	["int", "iFrame"],
	["vec4", "iMouse"],
	["vec4", "iDate"],
];

/** The uniforms a source declares itself, by name: `uniform highp float iTime;` or `uniform vec4 a, b[2];`. */
const declaredUniforms = (source) => {
	// What's commented out declares nothing.
	const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, "");
	const names = new Set();
	for (const [, list] of code.matchAll(/\buniform\s+(?:(?:lowp|mediump|highp)\s+)?\w+\s+([^;{}]+);/g)) {
		for (const one of list.split(",")) {
			const name = /^\s*(\w+)/.exec(one)?.[1];
			if (name) names.add(name);
		}
	}
	return names;
};

/** The source made into a fragment shader WebGL compiles, and how many lines were put before the person's own. */
const prepare = (source) => {
	const version = /^\s*#version\s+300\s+es/m.test(source) ? 3 : 1;
	const isShadertoy = /\bmainImage\s*\(/.test(source) && !/\bvoid\s+main\s*\(/.test(source);
	if (isShadertoy) {
		// Shadertoy's uniforms, but for those the source declares itself (a shader copied with its own iTime would
		// fail on a second one). The offset is counted from the head as it's made, so errors keep the person's lines.
		const declared = declaredUniforms(source);
		const uniforms = SHADERTOY_UNIFORMS.filter(([, name]) => !declared.has(name))
			.map(([type, name]) => `uniform ${type} ${name};\n`)
			.join("");
		const head = `#version 300 es\nprecision highp float;\nprecision highp int;\n${uniforms}out vec4 contextpenColor;\n`;
		const tail = "\nvoid main() {\n\tvec4 color = vec4(0.0, 0.0, 0.0, 1.0);\n\tmainImage(color, gl_FragCoord.xy);\n\tcontextpenColor = vec4(color.rgb, 1.0);\n}\n";
		// Its own #version line goes (the head has one), leaving the line empty so the lines after it keep their numbers.
		return { text: `${head}${source.replace(/^[ \t]*#version.*$/m, "")}${tail}`, offset: head.split("\n").length - 1, version: 3, form: "Shadertoy" };
	}
	// A plain shader keeps its own lines; a precision is added where it has none, after its #version if it has one.
	if (/\bprecision\s+(lowp|mediump|highp)\s+float/.test(source)) return { text: source, offset: 0, version, form: "plain" };
	const versionLine = /^\s*#version.*$/m.exec(source);
	if (versionLine) {
		const at = versionLine.index + versionLine[0].length;
		// One line goes in after the #version line, so every line after it is one further down.
		return { text: `${source.slice(0, at)}\nprecision highp float;${source.slice(at)}`, offset: 1, version, form: "plain" };
	}
	return { text: `precision highp float;\n${source}`, offset: 1, version, form: "plain" };
};

/** What the compiler said, a line each, with the line numbers of the person's own source. */
const readLog = (log, offset) =>
	String(log ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const match = /^(?:ERROR|WARNING):\s*\d+:(\d+):\s*(.*)$/.exec(line);
			if (!match) return { line: null, message: line };
			return { line: Math.max(1, Number(match[1]) - offset), message: match[2].replace(/\s+/g, " ").trim() };
		});

/** The controls a shader offers: its commented uniforms, with their range and where they start. */
export const controlsOf = (source) => {
	const found = [];
	const pattern = /^\s*uniform\s+(float|int|bool|vec3)\s+(\w+)\s*;\s*\/\/\s*(.*)$/gm;
	for (const [, type, name, note] of source.matchAll(pattern)) {
		if (BUILT_IN.has(name) || found.some((one) => one.name === name)) continue;
		if (type === "vec3") {
			if (!/colou?r/i.test(note)) continue;
			const hex = /#([0-9a-f]{6})/i.exec(note)?.[1] ?? "ffffff";
			found.push({ name, type, value: hex.match(/../g).map((pair) => parseInt(pair, 16) / 255), note: note.trim() });
			continue;
		}
		if (type === "bool") {
			found.push({ name, type, value: /\b(on|true|yes|1)\b/i.test(note) ? 1 : 0, note: note.trim() });
			continue;
		}
		const numbers = [...note.matchAll(/-?\d*\.?\d+(?:e-?\d+)?/gi)].map((match) => Number(match[0]));
		if (numbers.length < 2) continue;
		const [from, to] = numbers;
		const start = numbers[2] ?? from;
		found.push({ name, type, from, to, value: Math.min(Math.max(start, Math.min(from, to)), Math.max(from, to)), note: note.trim() });
	}
	return found;
};

/**
 * A canvas that plays a shader. `size` is the picture's own size in pixels; `duration` how long its time runs.
 * `load(url)` reads the source from the hub and compiles it; `compile(source)` takes it directly.
 */
export const createShader = ({ width = 1280, height = 720, duration = 10 } = {}) => {
	const canvas = document.createElement("canvas");
	canvas.className = "shader";
	canvas.width = width;
	canvas.height = height;
	const options = { preserveDrawingBuffer: true, antialias: false, premultipliedAlpha: false };
	const gl = canvas.getContext("webgl2", options) ?? canvas.getContext("webgl", options);
	const state = {
		time: 0,
		paused: true,
		rate: 1,
		frame: 0,
		program: null,
		uniforms: new Map(),
		values: new Map(),
		controls: [],
		errors: [],
		form: "",
		source: "",
		lastTick: 0,
		/** The animation frame asked for while playing, or 0. */
		raf: 0,
	};
	const fire = (type, detail) => canvas.dispatchEvent(detail ? new CustomEvent(type, { detail }) : new Event(type));

	// One triangle that covers the whole picture.
	let buffer = null;
	const makeBuffer = () => {
		buffer = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
	};
	if (gl) makeBuffer();
	// The graphics card can let go of the picture (sleep, a reset, too many pictures at once): it says so, and when
	// the card gives it back, the shader is built again as it was.
	const LOST = [{ line: null, message: "The graphics card let go of the picture for a moment; it comes back by itself." }];
	canvas.addEventListener("webglcontextlost", (event) => {
		event.preventDefault();
		state.program = null;
		state.errors = LOST;
		fire("compiled", { ok: false, errors: LOST });
	});
	canvas.addEventListener("webglcontextrestored", () => {
		makeBuffer();
		compile(state.source);
	});

	const shaderOf = (type, text) => {
		const shader = gl.createShader(type);
		gl.shaderSource(shader, text);
		gl.compileShader(shader);
		return shader;
	};

	/** Compiles a source; on an error the last good shader keeps drawing, and the errors say why. */
	const compile = (source) => {
		state.source = source;
		if (!gl) {
			state.errors = [{ line: null, message: "This browser can't draw WebGL." }];
			fire("compiled", { ok: false, errors: state.errors });
			return false;
		}
		if (gl.isContextLost()) {
			state.errors = LOST;
			fire("compiled", { ok: false, errors: LOST });
			return false;
		}
		const prepared = prepare(source);
		const fragment = shaderOf(gl.FRAGMENT_SHADER, prepared.text);
		if (!gl.getShaderParameter(fragment, gl.COMPILE_STATUS)) {
			state.errors = readLog(gl.getShaderInfoLog(fragment), prepared.offset);
			gl.deleteShader(fragment);
			fire("compiled", { ok: false, errors: state.errors });
			return false;
		}
		const vertex = shaderOf(gl.VERTEX_SHADER, VERTEX[prepared.version === 3 && gl instanceof WebGL2RenderingContext ? 3 : 1]);
		const program = gl.createProgram();
		gl.attachShader(program, vertex);
		gl.attachShader(program, fragment);
		gl.bindAttribLocation(program, 0, "position");
		gl.linkProgram(program);
		// A linked program keeps what it was built from: the shaders go now, so every edit doesn't leave two behind.
		for (const shader of [vertex, fragment]) {
			gl.detachShader(program, shader);
			gl.deleteShader(shader);
		}
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
			state.errors = readLog(gl.getProgramInfoLog(program), prepared.offset);
			gl.deleteProgram(program);
			fire("compiled", { ok: false, errors: state.errors });
			return false;
		}
		if (state.program) gl.deleteProgram(state.program);
		state.program = program;
		state.form = prepared.form;
		state.errors = [];
		state.uniforms = new Map();
		const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
		for (let index = 0; index < count; index += 1) {
			const info = gl.getActiveUniform(program, index);
			const name = info.name.replace(/\[0\]$/, "");
			state.uniforms.set(name, { location: gl.getUniformLocation(program, info.name), type: info.type });
		}
		// The controls it offers now, keeping where the person had moved the ones it still has.
		const before = state.values;
		state.controls = controlsOf(source).filter((control) => state.uniforms.has(control.name));
		state.values = new Map(state.controls.map((control) => [control.name, before.has(control.name) ? before.get(control.name) : control.value]));
		draw();
		fire("compiled", { ok: true, errors: [] });
		return true;
	};

	const set = (name, apply) => {
		const uniform = state.uniforms.get(name);
		if (uniform) apply(uniform.location, uniform.type);
	};

	/** Draws the picture at the current time. */
	const draw = () => {
		if (!gl || !state.program) return;
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.useProgram(state.program);
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		const { width: w, height: h } = canvas;
		for (const name of ["iTime", "u_time", "time"]) set(name, (at) => gl.uniform1f(at, state.time));
		for (const name of ["iTimeDelta"]) set(name, (at) => gl.uniform1f(at, 1 / 60));
		for (const name of ["iFrameRate"]) set(name, (at) => gl.uniform1f(at, 60));
		for (const name of ["iFrame", "u_frame"]) set(name, (at, type) => (type === gl.INT ? gl.uniform1i(at, state.frame) : gl.uniform1f(at, state.frame)));
		// A shader that declares Shadertoy's uniforms itself may make the size or the pointer a vec2.
		set("iResolution", (at, type) => (type === gl.FLOAT_VEC2 ? gl.uniform2f(at, w, h) : gl.uniform3f(at, w, h, 1)));
		for (const name of ["u_resolution", "resolution"]) set(name, (at) => gl.uniform2f(at, w, h));
		set("iMouse", (at, type) => (type === gl.FLOAT_VEC2 ? gl.uniform2f(at, 0, 0) : gl.uniform4f(at, 0, 0, 0, 0)));
		for (const name of ["u_mouse", "mouse"]) set(name, (at) => gl.uniform2f(at, 0, 0));
		set("iDate", (at) => {
			const now = new Date();
			gl.uniform4f(at, now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds());
		});
		for (const control of state.controls) {
			const value = state.values.get(control.name);
			set(control.name, (at, type) => {
				if (control.type === "vec3") gl.uniform3f(at, ...value);
				else if (type === gl.INT || type === gl.BOOL) gl.uniform1i(at, Math.round(value));
				else gl.uniform1f(at, value);
			});
		}
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	};

	/**
	 * While playing: time runs at the speed, round from the end to the start, a frame each animation frame. There's
	 * only ever one frame asked for (state.raf), so playing again before it comes doesn't start a second loop.
	 */
	const tick = (now) => {
		state.raf = 0;
		if (state.paused) return;
		const step = state.lastTick ? Math.min(0.1, (now - state.lastTick) / 1000) : 0;
		state.lastTick = now;
		const next = state.time + step * state.rate;
		state.time = next % duration;
		// Round past the end: the viewer's loop and Play it hear of it, as a video's would of its end.
		if (next >= duration) fire("wrapped");
		state.frame += 1;
		draw();
		fire("timeupdate");
		// What heard of the frame may have paused it, or paused and played it again, which asked for the next already.
		if (!state.paused && !state.raf) state.raf = requestAnimationFrame(tick);
	};

	Object.defineProperties(canvas, {
		currentTime: {
			get: () => state.time,
			set: (value) => {
				state.time = Math.min(Math.max(Number(value) || 0, 0), duration);
				draw();
				// As a video does: the move is told after the picture is there.
				queueMicrotask(() => {
					fire("seeking");
					fire("seeked");
					fire("timeupdate");
				});
			},
		},
		duration: { get: () => duration },
		paused: { get: () => state.paused },
		playbackRate: {
			get: () => state.rate,
			set: (value) => {
				state.rate = Number(value) || 1;
				fire("ratechange");
			},
		},
		muted: { value: true, writable: true },
		readyState: { get: () => (state.program ? 4 : 0) },
		videoWidth: { get: () => canvas.width },
		videoHeight: { get: () => canvas.height },
		// What the viewer and Claude read about it.
		shader: {
			get: () => ({
				form: state.form,
				errors: state.errors,
				controls: state.controls.map((control) => ({ ...control, value: state.values.get(control.name) })),
				source: state.source,
			}),
		},
	});
	canvas.play = () => {
		if (state.paused) {
			state.paused = false;
			state.lastTick = 0;
			if (!state.raf) state.raf = requestAnimationFrame(tick);
			fire("play");
			fire("playing");
		}
		return Promise.resolve();
	};
	canvas.pause = () => {
		if (!state.paused) {
			state.paused = true;
			cancelAnimationFrame(state.raf);
			state.raf = 0;
			fire("pause");
		}
	};
	canvas.compile = compile;
	canvas.draw = draw;
	/**
	 * Reads the source from an address and compiles it; the first good compile is the shader's loadedmetadata. A
	 * source that can't be read (its file moved or deleted) isn't compiled as nothing: the last good shader keeps
	 * drawing, and an error event tells of it, as a video's does of a file it can't load. It answers whether the
	 * source compiled, or null when there was none to read.
	 */
	canvas.load = async (url) => {
		const response = await fetch(url, { cache: "no-store" }).catch(() => null);
		const source = response?.ok ? await response.text().catch(() => null) : null;
		if (source === null) {
			fire("error");
			return null;
		}
		const first = !state.program;
		const ok = compile(source);
		if (ok && first) fire("loadedmetadata");
		return ok;
	};
	/** Moves a control: a number, or for a colour its red, green and blue from 0 to 1. */
	canvas.setControl = (name, value) => {
		if (!state.values.has(name)) return;
		state.values.set(name, value);
		draw();
		fire("controlchange", { name, value });
	};
	return canvas;
};

/**
 * The shader's filmstrip: frames across its time, side by side in one picture, drawn by a second player at a
 * small size. The same shape as the hub's filmstrip of a video.
 */
export const filmstripOf = (source, { width, height, duration, frames = 36, controls = new Map() }) => {
	const tall = 80;
	const wide = Math.max(8, Math.round((tall * width) / height));
	const player = createShader({ width: wide, height: tall, duration });
	if (!player.compile(source)) return null;
	for (const [name, value] of controls) player.setControl(name, value);
	const sheet = document.createElement("canvas");
	sheet.width = wide * frames;
	sheet.height = tall;
	const context = sheet.getContext("2d");
	for (let index = 0; index < frames; index += 1) {
		player.currentTime = ((index + 0.5) / frames) * duration;
		context.drawImage(player, index * wide, 0);
	}
	// Let the second context go: browsers keep only so many.
	player.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
	player.getContext("webgl")?.getExtension("WEBGL_lose_context")?.loseContext();
	return sheet;
};
