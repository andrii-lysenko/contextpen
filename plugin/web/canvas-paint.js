/**
 * Painting a recorded frame into a canvas itself, while a review holds the page still: the canvas keeps its place in
 * the page, its styles and how it blends, so what's drawn over it (a heading over smoke) stays over it, whatever the
 * layout. A 2D canvas is drawn on; a WebGL one gets a quad drawn across it, every bit of WebGL state it touches put
 * back afterwards, so the page's renderer (three.js and its state cache) finds it as it left it.
 */

const VERTEX = `attribute vec2 p; varying vec2 uv; void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const FRAGMENT = `precision mediump float; varying vec2 uv; uniform sampler2D picture; uniform float premultiply;
void main() { vec4 c = texture2D(picture, vec2(uv.x, 1.0 - uv.y)); gl_FragColor = premultiply > 0.5 ? vec4(c.rgb * c.a, c.a) : c; }`;

/** What each WebGL context needs to paint: a program, a quad, a texture (and a vertex array, where there are). */
const kits = new WeakMap();

const kitFor = (gl) => {
	if (kits.has(gl)) return kits.get(gl);
	const shader = (type, source) => {
		const made = gl.createShader(type);
		gl.shaderSource(made, source);
		gl.compileShader(made);
		return made;
	};
	const program = gl.createProgram();
	gl.attachShader(program, shader(gl.VERTEX_SHADER, VERTEX));
	gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAGMENT));
	gl.bindAttribLocation(program, 0, "p");
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		kits.set(gl, null);
		return null;
	}
	const two = typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
	const vertexArrays = two ? null : gl.getExtension("OES_vertex_array_object");
	const kit = {
		two,
		vertexArrays,
		program,
		buffer: gl.createBuffer(),
		texture: gl.createTexture(),
		vao: two ? gl.createVertexArray() : (vertexArrays?.createVertexArrayOES() ?? null),
		picture: gl.getUniformLocation(program, "picture"),
		premultiply: gl.getUniformLocation(program, "premultiply"),
		filled: false,
	};
	kits.set(gl, kit);
	return kit;
};

const ENABLES = ["BLEND", "DEPTH_TEST", "CULL_FACE", "SCISSOR_TEST", "STENCIL_TEST", "POLYGON_OFFSET_FILL", "SAMPLE_ALPHA_TO_COVERAGE", "SAMPLE_COVERAGE", "DITHER"];
const UNPACK = ["UNPACK_FLIP_Y_WEBGL", "UNPACK_PREMULTIPLY_ALPHA_WEBGL", "UNPACK_COLORSPACE_CONVERSION_WEBGL", "UNPACK_ALIGNMENT"];
const UNPACK_TWO = ["UNPACK_ROW_LENGTH", "UNPACK_SKIP_ROWS", "UNPACK_SKIP_PIXELS", "UNPACK_IMAGE_HEIGHT", "UNPACK_SKIP_IMAGES"];

/** A frame across a WebGL canvas, the context's state as it was before and after. */
const paintGL = (gl, source, width, height) => {
	if (gl.isContextLost()) return false;
	const kit = kitFor(gl);
	if (!kit) return false;
	const { two } = kit;
	const vaoBinding = two ? gl.VERTEX_ARRAY_BINDING : kit.vertexArrays?.VERTEX_ARRAY_BINDING_OES;
	const saved = {
		program: gl.getParameter(gl.CURRENT_PROGRAM),
		arrayBuffer: gl.getParameter(gl.ARRAY_BUFFER_BINDING),
		activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE),
		viewport: gl.getParameter(gl.VIEWPORT),
		colorMask: gl.getParameter(gl.COLOR_WRITEMASK),
		enables: ENABLES.map((name) => gl.isEnabled(gl[name])),
		unpack: UNPACK.map((name) => gl.getParameter(gl[name])),
		vao: vaoBinding ? gl.getParameter(vaoBinding) : null,
	};
	if (two) {
		saved.drawFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
		saved.readFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
		saved.unpackBuffer = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
		saved.unpackTwo = UNPACK_TWO.map((name) => gl.getParameter(gl[name]));
		saved.rasterizerDiscard = gl.isEnabled(gl.RASTERIZER_DISCARD);
	} else saved.framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
	gl.activeTexture(gl.TEXTURE0);
	saved.texture = gl.getParameter(gl.TEXTURE_BINDING_2D);
	if (two) saved.sampler = gl.getParameter(gl.SAMPLER_BINDING);
	// Without vertex arrays, attribute 0 is shared state: kept as it was.
	const attribute = kit.vao
		? null
		: {
				enabled: gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_ENABLED),
				buffer: gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING),
				size: gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_SIZE),
				type: gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_TYPE),
				normalized: gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED),
				stride: gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_STRIDE),
				offset: gl.getVertexAttribOffset(0, gl.VERTEX_ATTRIB_ARRAY_POINTER),
			};
	let painted = false;
	try {
		if (two) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
			for (const name of UNPACK_TWO) gl.pixelStorei(gl[name], 0);
			gl.disable(gl.RASTERIZER_DISCARD);
			gl.bindSampler(0, null);
		} else gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		for (const name of ENABLES) gl.disable(gl[name]);
		gl.colorMask(true, true, true, true);
		gl.viewport(0, 0, width, height);
		gl.useProgram(kit.program);
		if (two) gl.bindVertexArray(kit.vao);
		else if (kit.vao) kit.vertexArrays.bindVertexArrayOES(kit.vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, kit.buffer);
		if (!kit.filled || !kit.vao) {
			gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
			kit.filled = true;
		}
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		gl.bindTexture(gl.TEXTURE_2D, kit.texture);
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
		gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.uniform1i(kit.picture, 0);
		gl.uniform1f(kit.premultiply, gl.getContextAttributes()?.premultipliedAlpha === false ? 0 : 1);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
		painted = true;
	} finally {
		// As it was, every bit of it.
		if (attribute) {
			gl.bindBuffer(gl.ARRAY_BUFFER, attribute.buffer);
			gl.vertexAttribPointer(0, attribute.size, attribute.type, attribute.normalized, attribute.stride, attribute.offset);
			if (attribute.enabled) gl.enableVertexAttribArray(0);
			else gl.disableVertexAttribArray(0);
		}
		if (two) gl.bindVertexArray(saved.vao);
		else if (kit.vao) kit.vertexArrays.bindVertexArrayOES(saved.vao);
		gl.bindTexture(gl.TEXTURE_2D, saved.texture);
		if (two) gl.bindSampler(0, saved.sampler);
		gl.activeTexture(saved.activeTexture);
		gl.bindBuffer(gl.ARRAY_BUFFER, saved.arrayBuffer);
		gl.useProgram(saved.program);
		gl.viewport(...saved.viewport);
		gl.colorMask(...saved.colorMask);
		ENABLES.forEach((name, index) => (saved.enables[index] ? gl.enable(gl[name]) : gl.disable(gl[name])));
		UNPACK.forEach((name, index) => gl.pixelStorei(gl[name], saved.unpack[index]));
		if (two) {
			UNPACK_TWO.forEach((name, index) => gl.pixelStorei(gl[name], saved.unpackTwo[index]));
			gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, saved.unpackBuffer);
			if (saved.rasterizerDiscard) gl.enable(gl.RASTERIZER_DISCARD);
			gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, saved.drawFramebuffer);
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, saved.readFramebuffer);
		} else gl.bindFramebuffer(gl.FRAMEBUFFER, saved.framebuffer);
	}
	return painted;
};

/** A frame across a 2D canvas, its drawing state as it was. */
const paint2D = (context, source, width, height) => {
	context.save();
	try {
		context.setTransform(1, 0, 0, 1, 0, 0);
		context.globalAlpha = 1;
		context.globalCompositeOperation = "copy";
		context.filter = "none";
		context.shadowColor = "transparent";
		context.drawImage(source, 0, 0, width, height);
	} finally {
		context.restore();
	}
	return true;
};

/**
 * What paints frames into a canvas, given the kind of context the page made it with ("2d", "webgl", "webgl2"); null
 * when it can't be painted into (a canvas drawn from a worker, a WebGPU one).
 */
export const painterFor = (canvas, kind) => {
	let context = null;
	try {
		if (kind === "2d") context = canvas.getContext("2d");
		else if (kind === "webgl2") context = canvas.getContext("webgl2");
		else if (kind === "webgl" || kind === "experimental-webgl") context = canvas.getContext(kind);
	} catch {
		return null;
	}
	if (!context) return null;
	return (source) => {
		if (!source?.videoWidth) return false;
		try {
			return kind === "2d" ? paint2D(context, source, canvas.width, canvas.height) : paintGL(context, source, canvas.width, canvas.height);
		} catch {
			return false;
		}
	};
};
