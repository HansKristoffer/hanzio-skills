// Deterministic WebGL2 3D optical cinema stage for product-video compositions.
// Renders UI screenshots and <video> clips onto a 3D rounded glass display through a 4-pass
// RGBA16F HDR pipeline: physical RGB/OLED subpixels with anti-shimmer fade, studio softbox glass
// sheen, tile-accelerated golden-angle spiral depth of field, dual-tier Karis bloom, and filmic
// grading. Driven strictly by `film.seek(t)` so every frame is a pure function of time.
;(() => {
	const SENSOR_HEIGHT_MM = 24.0
	const NEAR_PLANE_M = 0.02
	const FAR_PLANE_M = 100.0
	const NEAR_CLIP_DEPTH_M = NEAR_PLANE_M + 1e-4

	const SUBPIXEL_MODES = { none: 0, rgb: 1, rgb_stripe: 1, bgr: 2, bgr_stripe: 2, oled: 3, oled_pentile: 3 }
	const BG_MODES = { void: 0, solid: 0, cyclorama: 1, transparent: 2 }

	// Inflated UI quad (+1.5% margin so straight edges get full SDF AA ramp under camera roll).
	const QUAD_MARGIN = 0.015
	const BASE_PLANE_QUAD = [
		{ x: -0.5 - QUAD_MARGIN, y: -0.5 - QUAD_MARGIN, u: -QUAD_MARGIN, v: 1 + QUAD_MARGIN },
		{ x: 0.5 + QUAD_MARGIN, y: -0.5 - QUAD_MARGIN, u: 1 + QUAD_MARGIN, v: 1 + QUAD_MARGIN },
		{ x: 0.5 + QUAD_MARGIN, y: 0.5 + QUAD_MARGIN, u: 1 + QUAD_MARGIN, v: -QUAD_MARGIN },
		{ x: -0.5 - QUAD_MARGIN, y: 0.5 + QUAD_MARGIN, u: -QUAD_MARGIN, v: -QUAD_MARGIN }
	]

	// ---------------------------------------------------------------------------
	// Pure math helpers (camera optics, color conversion, near-plane clipping)
	// ---------------------------------------------------------------------------

	const srgbToLinearChannel = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)

	/** Accepts '#rgb', '#rrggbb' (converted sRGB -> linear) or linear [r, g, b]. */
	function parseColorLinear(input, fallback) {
		if (Array.isArray(input) && input.length >= 3) {
			return [Number(input[0]) || 0, Number(input[1]) || 0, Number(input[2]) || 0]
		}
		if (typeof input === 'string') {
			const hex = input.trim().replace(/^#/, '')
			if (hex.length === 3) {
				const r = parseInt(hex[0] + hex[0], 16) / 255
				const g = parseInt(hex[1] + hex[1], 16) / 255
				const b = parseInt(hex[2] + hex[2], 16) / 255
				return [srgbToLinearChannel(r), srgbToLinearChannel(g), srgbToLinearChannel(b)]
			}
			if (hex.length === 6) {
				const r = parseInt(hex.slice(0, 2), 16) / 255
				const g = parseInt(hex.slice(2, 4), 16) / 255
				const b = parseInt(hex.slice(4, 6), 16) / 255
				return [srgbToLinearChannel(r), srgbToLinearChannel(g), srgbToLinearChannel(b)]
			}
		}
		return fallback.slice()
	}

	const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
	const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
	const scale3 = (v, s) => [v[0] * s, v[1] * s, v[2] * s]
	const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
	const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
	const normalize3 = (v) => {
		const len = Math.hypot(v[0], v[1], v[2])
		return len < 1e-7 ? [0, 0, 1] : [v[0] / len, v[1] / len, v[2] / len]
	}

	/** Physical focal length (mm) on a 24 mm full-frame vertical cinema gate -> vertical FOV (rad). */
	function verticalFovRad(focalLengthMm) {
		const f = Math.max(8.0, focalLengthMm)
		return 2.0 * Math.atan(SENSOR_HEIGHT_MM / (2.0 * f))
	}

	function perspectiveMat4(fovYRad, aspect, near, far) {
		const f = 1.0 / Math.tan(fovYRad * 0.5)
		const nf = 1.0 / (near - far)
		return new Float32Array([
			f / aspect, 0, 0, 0,
			0, f, 0, 0,
			0, 0, (far + near) * nf, -1,
			0, 0, 2.0 * far * near * nf, 0
		])
	}

	function lookAtWithRoll(eye, target, rollDeg) {
		const fwd = normalize3(sub3(target, eye))
		let worldUp = [0, 1, 0]
		if (Math.abs(dot3(fwd, worldUp)) > 0.995) worldUp = [0, 0, -1]
		let right = normalize3(cross3(fwd, worldUp))
		let up = cross3(right, fwd)

		if (Math.abs(rollDeg) > 1e-5) {
			const rad = (rollDeg * Math.PI) / 180
			const c = Math.cos(rad)
			const s = Math.sin(rad)
			const rotR = add3(scale3(right, c), scale3(up, s))
			const rotU = add3(scale3(right, -s), scale3(up, c))
			right = rotR
			up = rotU
		}

		const view = new Float32Array([
			right[0], up[0], -fwd[0], 0,
			right[1], up[1], -fwd[1], 0,
			right[2], up[2], -fwd[2], 0,
			-dot3(right, eye), -dot3(up, eye), dot3(fwd, eye), 1
		])
		return { view, right, up, fwd }
	}

	/** Maps UI UV (0,0 top-left, 1,1 bottom-right) to world position on the z=0 plane. */
	function planePointFromUv(uv, planeW, planeH) {
		return [(uv[0] - 0.5) * planeW, (0.5 - uv[1]) * planeH, 0.0]
	}

	/** Camera-space linear depth of a point on the z=0 UI plane (matches shader vViewDepth). */
	function focusDistanceForUv(eye, target, rollDeg, uv, planeW, planeH) {
		const { fwd } = lookAtWithRoll(eye, target, rollDeg)
		const p = planePointFromUv(uv, planeW, planeH)
		return Math.max(0.05, dot3(sub3(p, eye), fwd))
	}

	/** Thin-lens signed Circle of Confusion radius in pixels (matches DOF_FRAG). */
	function computeSignedCocRadiusPx(depthM, focalLengthM, apertureFstop, focusDistanceM, viewportHeight, maxCocPx) {
		const d = Math.max(0.05, depthM)
		const denom = Math.max(0.01, apertureFstop * Math.max(0.02, focusDistanceM - focalLengthM))
		const cocDiamM = ((focalLengthM * focalLengthM) / denom) * ((d - focusDistanceM) / d)
		const cocRadPx = 0.5 * cocDiamM * (viewportHeight / (SENSOR_HEIGHT_MM / 1000))
		return Math.max(-maxCocPx, Math.min(maxCocPx, cocRadPx))
	}

	/** Exact Z distance to frame the display plane flat at `fill` of the viewport. */
	function fitDistance(planeW, planeH, focalLengthMm, aspect, fill = 0.85) {
		const halfTanY = Math.tan(verticalFovRad(focalLengthMm) * 0.5)
		const f = Math.max(0.1, Math.min(1.0, fill))
		const zH = planeH / (2 * f * halfTanY)
		const zW = planeW / (2 * f * halfTanY * Math.max(0.1, aspect))
		return Math.max(zH, zW)
	}

	/** Clips the inflated UI quad against `viewDepth >= NEAR_CLIP_DEPTH_M` (0..3 triangles). */
	function clipQuadToNearPlane(planeW, planeH, view) {
		const depths = BASE_PLANE_QUAD.map((v) => {
			const wx = v.x * planeW
			const wy = v.y * planeH
			const viewZ = view[2] * wx + view[6] * wy + view[14]
			return -viewZ - NEAR_CLIP_DEPTH_M
		})
		const poly = []
		for (let i = 0; i < 4; i++) {
			const curr = BASE_PLANE_QUAD[i]
			const next = BASE_PLANE_QUAD[(i + 1) % 4]
			const dCurr = depths[i]
			const dNext = depths[(i + 1) % 4]
			const currIn = dCurr >= 0
			const nextIn = dNext >= 0
			if (currIn) poly.push(curr)
			if (currIn !== nextIn && dCurr !== 0 && dNext !== 0) {
				const denom = dCurr - dNext
				const t = Math.abs(denom) > 1e-9 ? Math.max(0, Math.min(1, dCurr / denom)) : 0.5
				poly.push({
					x: curr.x + (next.x - curr.x) * t,
					y: curr.y + (next.y - curr.y) * t,
					u: curr.u + (next.u - curr.u) * t,
					v: curr.v + (next.v - curr.v) * t
				})
			}
		}
		if (poly.length < 3) return new Float32Array(0)
		const out = new Float32Array((poly.length - 2) * 3 * 4)
		let offset = 0
		for (let i = 1; i + 1 < poly.length; i++) {
			for (const v of [poly[0], poly[i], poly[i + 1]]) {
				out[offset++] = v.x
				out[offset++] = v.y
				out[offset++] = v.u
				out[offset++] = v.v
			}
		}
		return out
	}

	// ---------------------------------------------------------------------------
	// GLSL ES 3.00 shaders (WebGL2)
	// ---------------------------------------------------------------------------

	const GLSL_HEAD = '#version 300 es\nprecision highp float;\nprecision highp int;\n'

	const FULLSCREEN_VERT = `${GLSL_HEAD}
out vec2 vUv;
void main() {
	vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
	vUv = pos * 0.5 + 0.5;
	gl_Position = vec4(pos, 0.0, 1.0);
}
`

	const BG_FRAG = `${GLSL_HEAD}
in vec2 vUv;

uniform int uBgMode;
uniform vec3 uBgColor;
uniform vec3 uCycInner;
uniform vec3 uCycOuter;
uniform float uAspect;
uniform float uHalfTanY;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform vec2 uPlaneSize;
uniform float uCornerRadiusM;
uniform vec3 uLightPoolPos;

layout(location = 0) out vec4 outScene;
layout(location = 1) out float outCoverage;

const float WALL_Z = -0.35;

float sdRoundedBox(vec2 p, vec2 b, float r) {
	vec2 q = abs(p) - b + vec2(r);
	return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
	if (uBgMode == 2) {
		outScene = vec4(0.0, 0.0, 0.0, 100.0);
		outCoverage = 0.0;
		return;
	}
	vec2 ndc = vUv * 2.0 - 1.0;
	vec3 rd = normalize(uCamFwd + uCamRight * (ndc.x * uHalfTanY * uAspect) + uCamUp * (ndc.y * uHalfTanY));

	vec3 col = (uBgMode == 0) ? uBgColor : uCycOuter;
	float wallDepth = 20.0;
	if (rd.z < -1e-4) {
		float t = (WALL_Z - uCamPos.z) / rd.z;
		if (t > 0.05) {
			vec3 hit = uCamPos + rd * t;
			wallDepth = max(0.05, dot(hit - uCamPos, uCamFwd));
			if (uBgMode == 1) {
				vec2 shadowOff = vec2(-uLightPoolPos.x * 0.07, -0.055 - uLightPoolPos.y * 0.05);
				float sd = sdRoundedBox(hit.xy - shadowOff, 0.5 * uPlaneSize, uCornerRadiusM);
				float shadow = 1.0 - smoothstep(-0.08, 0.24, sd);
				float wallRad = length(hit.xy - vec2(0.0, 0.08));
				col = mix(uCycInner, uCycOuter, smoothstep(0.0, 1.85, wallRad));
				col *= (1.0 - 0.62 * shadow);
			}
		}
	}
	outScene = vec4(col, wallDepth);
	outCoverage = 0.0;
}
`

	const WINDOW_VERT = `${GLSL_HEAD}
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
uniform vec2 uPlaneSize;
uniform mat4 uView;
uniform mat4 uProj;
out vec2 vUv;
out vec3 vWorldPos;
out float vViewDepth;
void main() {
	vec3 worldPos = vec3(aPos.x * uPlaneSize.x, aPos.y * uPlaneSize.y, 0.0);
	vec4 viewPos = uView * vec4(worldPos, 1.0);
	vUv = aUv;
	vWorldPos = worldPos;
	vViewDepth = -viewPos.z;
	gl_Position = uProj * viewPos;
}
`

	const WINDOW_FRAG = `${GLSL_HEAD}
in vec2 vUv;
in vec3 vWorldPos;
in float vViewDepth;

uniform sampler2D uFrameCurr;
uniform sampler2D uFrameNext;
uniform float uTransitionMix;

uniform vec2 uPlaneSize;
uniform vec2 uVirtualRes;
uniform int uSubpixelLayout;
uniform float uSubpixelStrength;
uniform float uSubpixelPeak;
uniform float uPixelGap;

uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uHalfTanY;
uniform float uGlassReflectivity;
uniform float uGlassRoughness;
uniform float uLightPoolIntensity;
uniform vec3 uLightPoolPos;
uniform vec2 uLightPoolSpread;
uniform vec3 uLightPoolColor;
uniform float uCornerRadiusNorm;
uniform float uCornerRadiusM;
uniform float uBezelNorm;

uniform int uBgMode;
uniform vec3 uBgColor;
uniform vec3 uCycInner;
uniform vec3 uCycOuter;
uniform vec2 uViewportRes;

layout(location = 0) out vec4 outScene;
layout(location = 1) out float outCoverage;

const float WALL_Z = -0.35;
const float PI = 3.14159265359;

float sdRoundedBox(vec2 p, vec2 b, float r) {
	vec2 q = abs(p) - b + vec2(r);
	return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float pulseIntegralLocal(float f, float lo, float hi) {
	float n = floor(f);
	float fr = f - n;
	return n * (hi - lo) + clamp(fr - lo, 0.0, hi - lo);
}

float filteredPulse(float x, float fw, float lo, float hi) {
	float f = fract(x);
	float halfW = clamp(fw * 0.5, 0.002, 0.5);
	return (pulseIntegralLocal(f + halfW, lo, hi) - pulseIntegralLocal(f - halfW, lo, hi)) / (2.0 * halfW);
}

vec3 evalSubpixelMask(vec2 px, vec2 fw, int layoutMode, float gap, out vec3 meanMask) {
	if (layoutMode == 0) {
		meanMask = vec3(1.0);
		return vec3(1.0);
	}
	if (layoutMode == 3) {
		float aa = clamp(max(fw.x, fw.y) * 0.65, 0.015, 0.22);
		vec2 c = fract(px) - 0.5;
		float g = 1.0 - smoothstep(-aa, aa, length(c * vec2(1.0, 0.72)) - 0.19);
		vec2 k = fract(px + 0.5) - 0.5;
		float rb = 1.0 - smoothstep(-aa, aa, abs(k.x) + abs(k.y) - 0.27);
		float par = mod(floor(px.x + 0.5) + floor(px.y + 0.5), 2.0);
		float meanG = PI * 0.19 * 0.19 / 0.72;
		float meanRB = 0.27 * 0.27;
		meanMask = vec3(meanRB, meanG, meanRB);
		return vec3(rb * (1.0 - par), g, rb * par);
	}
	float gY = clamp(gap * 0.5, 0.0, 0.35);
	float yMask = filteredPulse(px.y, fw.y, gY, 1.0 - gY);
	float yDuty = max(0.05, 1.0 - 2.0 * gY);

	float gX = clamp(gap * 0.22, 0.0, 0.10);
	float xDuty = max(0.05, (1.0 / 3.0) - 2.0 * gX);
	float s0 = filteredPulse(px.x, fw.x, 0.0000 + gX, 0.3333 - gX);
	float s1 = filteredPulse(px.x, fw.x, 0.3333 + gX, 0.6667 - gX);
	float s2 = filteredPulse(px.x, fw.x, 0.6667 + gX, 1.0000 - gX);

	meanMask = vec3(xDuty * yDuty);
	if (layoutMode == 1) {
		return vec3(s0, s1, s2) * yMask;
	}
	return vec3(s2, s1, s0) * yMask;
}

vec3 softboxRefl(vec3 P, vec3 R, float rough) {
	if (R.z <= 0.001) return vec3(0.0);
	float t = (uLightPoolPos.z - P.z) / R.z;
	if (t <= 0.0) return vec3(0.0);
	vec2 hit = (P + R * t).xy;
	vec2 halfSpread = max(uLightPoolSpread * 0.5, vec2(0.05));
	vec2 q = abs(hit - uLightPoolPos.xy) - halfSpread;
	float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
	float pen = mix(0.05, 0.45, rough) * t;
	vec2 qn = (hit - uLightPoolPos.xy) / halfSpread;
	float hotspot = mix(0.45, 1.0, exp(-dot(qn, qn) * 0.9));
	return uLightPoolColor * hotspot * (1.0 - smoothstep(-pen, pen, sd));
}

vec3 sampleStudioEnv(vec3 R, float roughness) {
	float overhead = smoothstep(0.05 - roughness * 0.2, 0.85, R.y);
	float softboxDelta = R.x * (2.0 - roughness * 0.9);
	float softboxX = exp(-softboxDelta * softboxDelta);
	vec3 keyCol = vec3(0.95, 0.97, 1.04) * overhead * (0.25 + 0.75 * softboxX) * 0.45;
	vec3 horizon = vec3(0.04, 0.05, 0.065) * exp(-abs(R.y) * 4.5);
	return keyCol + horizon;
}

vec3 evalBackdrop(vec2 screenUv) {
	if (uBgMode == 2) return vec3(0.0);
	if (uBgMode == 0) return uBgColor;
	float asp = uViewportRes.x / max(1.0, uViewportRes.y);
	vec2 ndc = screenUv * 2.0 - 1.0;
	vec3 rd = normalize(uCamFwd + uCamRight * (ndc.x * uHalfTanY * asp) + uCamUp * (ndc.y * uHalfTanY));
	if (rd.z < -1e-4) {
		float t = (WALL_Z - uCamPos.z) / rd.z;
		if (t > 0.05) {
			vec3 hit = uCamPos + rd * t;
			vec2 shadowOff = vec2(-uLightPoolPos.x * 0.07, -0.055 - uLightPoolPos.y * 0.05);
			float sd = sdRoundedBox(hit.xy - shadowOff, 0.5 * uPlaneSize, uCornerRadiusM);
			float shadow = 1.0 - smoothstep(-0.08, 0.24, sd);
			float wallRad = length(hit.xy - vec2(0.0, 0.08));
			return mix(uCycInner, uCycOuter, smoothstep(0.0, 1.85, wallRad)) * (1.0 - 0.62 * shadow);
		}
	}
	return uCycOuter;
}

void main() {
	float planeAspect = uPlaneSize.x / max(0.001, uPlaneSize.y);
	vec2 boxP = vec2((vUv.x - 0.5) * planeAspect, vUv.y - 0.5);
	vec2 halfExt = vec2(0.5 * planeAspect, 0.5);
	float d = sdRoundedBox(boxP, halfExt, uCornerRadiusNorm);
	float aa = max(fwidth(d), 0.0005);
	float edgeAlpha = 1.0 - smoothstep(-aa * 0.5, aa * 0.5, d);

	vec2 px = vUv * uVirtualRes;
	vec2 fw = max(fwidth(px), vec2(0.0005));
	vec2 dUdx = dFdx(vUv);
	vec2 dUdy = dFdy(vUv);
	if (edgeAlpha <= 0.002) discard;
	float pxFootprint = max(fw.x, fw.y);
	float subpixelVis = 1.0 - smoothstep(0.10, 0.30, pxFootprint);

	vec2 snappedUv = (floor(px) + 0.5) / uVirtualRes;
	vec2 sampleUv = clamp(mix(vUv, snappedUv, subpixelVis * 0.85), vec2(0.0002), vec2(0.9998));

	vec3 lin0 = textureGrad(uFrameCurr, sampleUv, dUdx, dUdy).rgb;
	vec3 lin1 = (uTransitionMix > 0.001) ? textureGrad(uFrameNext, sampleUv, dUdx, dUdy).rgb : lin0;
	vec3 rawLin = mix(lin0, lin1, uTransitionMix);

	vec3 meanMask;
	vec3 mask = evalSubpixelMask(px, fw, uSubpixelLayout, uPixelGap, meanMask);
	vec3 unit = mask / max(meanMask, vec3(1e-4));
	vec3 peak = rawLin / max(meanMask, vec3(1e-4));
	vec3 ped = clamp((peak - vec3(uSubpixelPeak)) / max(peak - rawLin, vec3(1e-4)), 0.0, 1.0);
	vec3 maskedLin = rawLin * mix(unit, vec3(1.0), ped);
	vec3 panelLin = mix(rawLin, maskedLin, subpixelVis * uSubpixelStrength);

	if (uBezelNorm > 0.0001) {
		float bezelMask = smoothstep(-uBezelNorm - aa, -uBezelNorm + aa, d);
		float rimDist = (d + uBezelNorm * 0.42) / max(aa * 1.4, uBezelNorm * 0.22);
		float innerRim = exp(-rimDist * rimDist);
		float topCatch = (1.0 - smoothstep(-0.45, 0.35, boxP.y)) * 0.16 + 0.04;
		vec3 bezelCol = vec3(0.026, 0.029, 0.036) + vec3(innerRim * topCatch) * uLightPoolColor;
		panelLin = mix(panelLin, bezelCol, bezelMask * 0.92);
	}

	vec3 N = vec3(0.0, 0.0, 1.0);
	vec3 V = normalize(uCamPos - vWorldPos);
	float ndotv = max(dot(N, V), 0.0);
	float fresnel = 0.04 + 0.96 * pow(1.0 - ndotv, 5.0);
	vec3 R = reflect(-V, N);

	vec2 poolDelta = (vWorldPos.xy - uLightPoolPos.xy) / max(vec2(0.05), uLightPoolSpread);
	float lightPool = exp(-dot(poolDelta, poolDelta));
	vec3 sbox = softboxRefl(vWorldPos, R, uGlassRoughness);
	vec3 envRefl = sampleStudioEnv(R, uGlassRoughness) * uGlassReflectivity * fresnel;
	vec3 glassGlow = sbox * uLightPoolIntensity * 1.85 * fresnel +
					 uLightPoolColor * uLightPoolIntensity * lightPool * (0.008 + 0.12 * fresnel);

	vec3 radiance = panelLin + envRefl + glassGlow;

	if (edgeAlpha < 0.998 && uBgMode != 2) {
		vec3 bg = evalBackdrop(gl_FragCoord.xy / uViewportRes);
		radiance = mix(bg, radiance, edgeAlpha);
	} else if (uBgMode == 2) {
		radiance *= edgeAlpha;
	}

	outScene = vec4(radiance, vViewDepth);
	outCoverage = edgeAlpha;
}
`

	const DOF_TILE_BUILD_FRAG = `${GLSL_HEAD}
uniform sampler2D uSceneTex;
uniform sampler2D uCoverageTex;
uniform ivec2 uSceneSize;
uniform float uViewportHeight;
uniform float uFocalLengthM;
uniform float uApertureFstop;
uniform float uFocusDistanceM;
uniform float uMaxCocPx;
out vec4 outTile;

const float SENSOR_HEIGHT_M = 0.024;

float computeSignedCocRadiusPx(float depthM) {
	float d = max(0.05, depthM);
	float denom = max(0.01, uApertureFstop * max(0.02, uFocusDistanceM - uFocalLengthM));
	float cocDiamM = (uFocalLengthM * uFocalLengthM / denom) * ((d - uFocusDistanceM) / d);
	float cocRadPx = 0.5 * cocDiamM * (uViewportHeight / SENSOR_HEIGHT_M);
	return clamp(cocRadPx, -uMaxCocPx, uMaxCocPx);
}

void main() {
	ivec2 tileCoord = ivec2(gl_FragCoord.xy);
	ivec2 base = tileCoord * 16;
	float maxAbs = 0.0;
	float maxNear = 0.0;
	float hasPlane = 0.0;
	for (int y = 0; y < 16; ++y) {
		int py = min(base.y + y, uSceneSize.y - 1);
		for (int x = 0; x < 16; ++x) {
			int px = min(base.x + x, uSceneSize.x - 1);
			float depth = texelFetch(uSceneTex, ivec2(px, py), 0).a;
			float cov = texelFetch(uCoverageTex, ivec2(px, py), 0).r;
			float coc = computeSignedCocRadiusPx(depth);
			maxAbs = max(maxAbs, abs(coc));
			if (coc < 0.0) maxNear = max(maxNear, -coc);
			if (cov > 0.001) hasPlane = 1.0;
		}
	}
	outTile = vec4(maxAbs, maxNear, 0.0, hasPlane);
}
`

	const DOF_TILE_DILATE_FRAG = `${GLSL_HEAD}
uniform sampler2D uTileSrc;
uniform ivec2 uTileSize;
uniform int uTileRadius;
out vec4 outTile;
void main() {
	ivec2 tc = ivec2(gl_FragCoord.xy);
	float maxAbs = 0.0;
	float maxNear = 0.0;
	float hasPlane = 0.0;
	int r = min(uTileRadius, 8);
	for (int dy = -8; dy <= 8; ++dy) {
		if (dy < -r || dy > r) continue;
		int ty = clamp(tc.y + dy, 0, uTileSize.y - 1);
		for (int dx = -8; dx <= 8; ++dx) {
			if (dx < -r || dx > r) continue;
			int tx = clamp(tc.x + dx, 0, uTileSize.x - 1);
			vec4 t = texelFetch(uTileSrc, ivec2(tx, ty), 0);
			maxAbs = max(maxAbs, t.x);
			maxNear = max(maxNear, t.y);
			hasPlane = max(hasPlane, t.w);
		}
	}
	outTile = vec4(maxAbs, maxNear, 0.0, hasPlane);
}
`

	const DOF_FRAG = `${GLSL_HEAD}
in vec2 vUv;

uniform sampler2D uSceneTex;
uniform sampler2D uCoverageTex;
uniform sampler2D uTileTex;
uniform ivec2 uTileSize;
uniform vec2 uTexelSize;
uniform float uViewportHeight;
uniform float uFocalLengthM;
uniform float uApertureFstop;
uniform float uFocusDistanceM;
uniform float uMaxCocPx;
uniform int uTapCount;
uniform float uAxialCA;
uniform int uTransparentBg;

layout(location = 0) out vec4 outDof;
layout(location = 1) out float outDofCov;

const float GOLDEN_ANGLE = 2.399963229728653;
const float SENSOR_HEIGHT_M = 0.024;

float computeSignedCocRadiusPx(float depthM) {
	float d = max(0.05, depthM);
	float denom = max(0.01, uApertureFstop * max(0.02, uFocusDistanceM - uFocalLengthM));
	float cocDiamM = (uFocalLengthM * uFocalLengthM / denom) * ((d - uFocusDistanceM) / d);
	float cocRadPx = 0.5 * cocDiamM * (uViewportHeight / SENSOR_HEIGHT_M);
	return clamp(cocRadPx, -uMaxCocPx, uMaxCocPx);
}

float ign(vec2 p) {
	return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
	vec4 center = texture(uSceneTex, vUv);
	float centerCov = (uTransparentBg != 0) ? texture(uCoverageTex, vUv).r : 1.0;
	float centerCoc = computeSignedCocRadiusPx(center.a);
	float absCenterCoc = abs(centerCoc);
	float normCoc = (uMaxCocPx > 0.001) ? (centerCoc / uMaxCocPx) : 0.0;

	ivec2 tileCoord = clamp(ivec2(gl_FragCoord.xy) / 16, ivec2(0), uTileSize - ivec2(1));
	vec4 tile = texelFetch(uTileTex, tileCoord, 0);
	float tileMaxNear = tile.y;
	float tileHasPlane = tile.w;

	float maxRadius = max(absCenterCoc * (1.0 + uAxialCA), tileMaxNear);
	if (uMaxCocPx < 0.25 || uTapCount <= 1 || maxRadius < 0.35 || (tileHasPlane < 0.5 && uTransparentBg == 0)) {
		outDof = vec4(center.rgb, normCoc);
		outDofCov = centerCov;
		return;
	}

	float radFrac = clamp(maxRadius / max(1.0, uMaxCocPx * 0.45), 0.14, 1.0);
	int localTaps = clamp(int(ceil(float(uTapCount) * radFrac)), min(24, uTapCount), uTapCount);
	float fTaps = float(localTaps);

	float angleJitter = ign(gl_FragCoord.xy) * 6.2831853;
	float radJitter = ign(gl_FragCoord.xy + vec2(17.3, 9.1));

	vec3 caScale = 1.0 + uAxialCA * vec3(-1.0, 1.0, -1.0) * sign(centerCoc);
	vec3 absCenter3 = vec3(absCenterCoc) * caScale;

	vec3 acc = center.rgb;
	vec3 totalW = vec3(1.0);
	float accCov = centerCov;
	float totalCovW = 1.0;

	for (int i = 0; i < 256; ++i) {
		if (i >= localTaps) break;
		float fi = float(i);
		float rNorm = sqrt((fi + radJitter) / fTaps);
		float rPx = rNorm * maxRadius;
		float theta = (fi + 0.5) * GOLDEN_ANGLE + angleJitter;
		vec2 offset = vec2(cos(theta), sin(theta)) * rPx * uTexelSize;
		vec2 sampleUv = clamp(vUv + offset, vec2(0.0005), vec2(0.9995));

		vec4 s = textureLod(uSceneTex, sampleUv, 0.0);
		float sCoc = computeSignedCocRadiusPx(s.a);
		float absSCoc = abs(sCoc);

		vec3 sCaScale = 1.0 + uAxialCA * vec3(-1.0, 1.0, -1.0) * sign(sCoc);
		vec3 sampleReach3 = smoothstep(vec3(rPx - 1.5), vec3(rPx + 1.5), vec3(absSCoc) * sCaScale);
		vec3 centerReach3 = smoothstep(vec3(rPx - 1.5), vec3(rPx + 1.5), absCenter3);

		vec3 fgReject3 = (s.a < center.a - 0.015) ? sampleReach3 : vec3(1.0);
		vec3 w3 = (sCoc < -0.5 && s.a < center.a - 0.005) ? sampleReach3 : (centerReach3 * fgReject3);

		acc += s.rgb * w3;
		totalW += w3;

		if (uTransparentBg != 0) {
			float wg = w3.g;
			if (wg > 0.0001) {
				accCov += textureLod(uCoverageTex, sampleUv, 0.0).r * wg;
				totalCovW += wg;
			}
		}
	}

	outDof = vec4(acc / totalW, normCoc);
	outDofCov = (uTransparentBg != 0) ? (accCov / totalCovW) : 1.0;
}
`

	const BLOOM_PREFILTER_FRAG = `${GLSL_HEAD}
in vec2 vUv;
uniform sampler2D uDofTex;
uniform vec2 uSrcTexelSize;
uniform float uThreshold;
out vec4 outBloom;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec3 softThreshold(vec3 c, float thresh) {
	float br = max(c.r, max(c.g, c.b));
	float knee = max(0.001, thresh * 0.38);
	float soft = clamp(br - thresh + knee, 0.0, 2.0 * knee);
	soft = (soft * soft) / (4.0 * knee);
	float contrib = max(soft, br - thresh) / max(br, 0.0001);
	return c * max(contrib, 0.0);
}

void main() {
	vec2 o = uSrcTexelSize;
	vec3 c0 = texture(uDofTex, vUv + vec2(-o.x, -o.y)).rgb;
	vec3 c1 = texture(uDofTex, vUv + vec2( o.x, -o.y)).rgb;
	vec3 c2 = texture(uDofTex, vUv + vec2(-o.x,  o.y)).rgb;
	vec3 c3 = texture(uDofTex, vUv + vec2( o.x,  o.y)).rgb;

	float w0 = 1.0 / (1.0 + luma(c0));
	float w1 = 1.0 / (1.0 + luma(c1));
	float w2 = 1.0 / (1.0 + luma(c2));
	float w3 = 1.0 / (1.0 + luma(c3));
	vec3 avg = (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3) / (w0 + w1 + w2 + w3);

	outBloom = vec4(softThreshold(avg, uThreshold), 1.0);
}
`

	const BLOOM_DOWN_FRAG = `${GLSL_HEAD}
in vec2 vUv;
uniform sampler2D uSrcTex;
uniform vec2 uSrcTexelSize;
out vec4 outColor;
void main() {
	vec2 o = uSrcTexelSize * 0.5;
	vec3 s = 0.25 * (
		texture(uSrcTex, vUv + vec2(-o.x, -o.y)).rgb +
		texture(uSrcTex, vUv + vec2( o.x, -o.y)).rgb +
		texture(uSrcTex, vUv + vec2(-o.x,  o.y)).rgb +
		texture(uSrcTex, vUv + vec2( o.x,  o.y)).rgb
	);
	outColor = vec4(s, 1.0);
}
`

	const BLOOM_BLUR_FRAG = `${GLSL_HEAD}
in vec2 vUv;
uniform sampler2D uSrcTex;
uniform vec2 uDirection;
out vec4 outColor;
void main() {
	vec3 sum = texture(uSrcTex, vUv).rgb * 0.2270270270;
	sum += texture(uSrcTex, vUv + uDirection * 1.3846153846).rgb * 0.3162162162;
	sum += texture(uSrcTex, vUv - uDirection * 1.3846153846).rgb * 0.3162162162;
	sum += texture(uSrcTex, vUv + uDirection * 3.2307692308).rgb * 0.0702702703;
	sum += texture(uSrcTex, vUv - uDirection * 3.2307692308).rgb * 0.0702702703;
	outColor = vec4(sum, 1.0);
}
`

	const COMPOSITE_FRAG = `${GLSL_HEAD}
in vec2 vUv;

uniform sampler2D uDofTex;
uniform sampler2D uDofCovTex;
uniform sampler2D uBloomTightTex;
uniform sampler2D uBloomWideTex;
uniform float uBloomIntensity;
uniform float uExposureEv;
uniform float uHighlightShoulder;
uniform float uVignette;
uniform float uGrainAmount;
uniform float uGrainSize;
uniform float uChromaticAberration;
uniform uint uFrameIndex;
uniform uint uSeed;
uniform int uTransparentBg;
uniform float uAspect;

out vec4 outColor;

vec3 uiHighlightShoulder(vec3 x, float knee) {
	vec3 over = max(x - vec3(knee), vec3(0.0));
	float headroom = max(0.05, 1.0 - knee);
	vec3 compressed = vec3(knee) + headroom * (over / (over + vec3(headroom)));
	return mix(x, compressed, step(vec3(knee), x));
}

vec3 linearToSrgb(vec3 lin) {
	vec3 c = clamp(lin, 0.0, 1.0);
	vec3 lo = c * 12.92;
	vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
	return mix(lo, hi, step(vec3(0.0031308), c));
}

float pcgHash(uvec2 p, uint frameIdx, uint seed) {
	uint h = p.x * 374761393u + p.y * 668265263u + frameIdx * 2246822519u + seed * 3266489917u;
	h = (h ^ (h >> 13u)) * 1274126177u;
	h = h ^ (h >> 16u);
	return float(h) * (1.0 / 4294967295.0);
}

float filmGrain(vec2 fragCoord, float grainSize, uint frameIdx, uint seed) {
	vec2 p = fragCoord / max(0.5, grainSize);
	vec2 ip = floor(p);
	vec2 fp = fract(p);
	fp = fp * fp * (3.0 - 2.0 * fp);
	uvec2 u0 = uvec2(max(ip, vec2(0.0)));
	float n00 = pcgHash(u0, frameIdx, seed);
	float n10 = pcgHash(u0 + uvec2(1u, 0u), frameIdx, seed);
	float n01 = pcgHash(u0 + uvec2(0u, 1u), frameIdx, seed);
	float n11 = pcgHash(u0 + uvec2(1u, 1u), frameIdx, seed);
	float v1 = mix(mix(n00, n10, fp.x), mix(n01, n11, fp.x), fp.y);
	float v2 = pcgHash(u0 + uvec2(31u, 17u), frameIdx ^ 0x9e3779b9u, seed);
	return (v1 + v2) - 1.0;
}

void main() {
	vec3 dof;
	if (uChromaticAberration > 0.0005) {
		vec2 radial = vUv - 0.5;
		float r2 = dot(radial, radial);
		vec2 caShift = radial * r2 * uChromaticAberration * 0.012;
		dof.r = texture(uDofTex, clamp(vUv + caShift, vec2(0.0005), vec2(0.9995))).r;
		dof.g = texture(uDofTex, vUv).g;
		dof.b = texture(uDofTex, clamp(vUv - caShift, vec2(0.0005), vec2(0.9995))).b;
	} else {
		dof = texture(uDofTex, vUv).rgb;
	}

	vec3 bloomTight = texture(uBloomTightTex, vUv).rgb;
	vec3 bloomWide = texture(uBloomWideTex, vUv).rgb;
	vec3 bloom = (bloomTight * 0.65 + bloomWide * 0.55) * uBloomIntensity;

	float alpha = 1.0;
	vec3 hdr;
	if (uTransparentBg != 0) {
		float cov = texture(uDofCovTex, vUv).r;
		float bloomAlpha = clamp(max(bloom.r, max(bloom.g, bloom.b)) * 0.85, 0.0, 1.0);
		alpha = clamp(cov + bloomAlpha * (1.0 - cov), 0.0, 1.0);
		hdr = (alpha > 1e-4) ? ((dof + bloom) / alpha) * exp2(uExposureEv) : vec3(0.0);
	} else {
		hdr = (dof + bloom) * exp2(uExposureEv);
		vec2 centered = (vUv - 0.5) * vec2(min(uAspect, 1.8) * 0.78, 1.0);
		float vig = 1.0 - uVignette * clamp(dot(centered, centered) * 1.45, 0.0, 0.92);
		hdr *= vig;
	}

	vec3 graded = uiHighlightShoulder(max(hdr, vec3(0.0)), uHighlightShoulder);
	vec3 srgb = linearToSrgb(graded);

	if (uGrainAmount > 0.0001) {
		float g = filmGrain(gl_FragCoord.xy, max(1.0, uGrainSize), uFrameIndex, uSeed);
		float luma = dot(srgb, vec3(0.2126, 0.7152, 0.0722));
		float weight = mix(0.85, 0.25, smoothstep(0.2, 0.95, luma));
		srgb = clamp(srgb + vec3(g * uGrainAmount * 0.55 * weight), 0.0, 1.0);
	} else {
		// Static +/-0.5 LSB dither prevents 8-bit cyclorama banding while keeping holds bit-identical.
		float d = (pcgHash(uvec2(gl_FragCoord.xy), 0u, uSeed) - 0.5) / 255.0;
		srgb = clamp(srgb + vec3(d), 0.0, 1.0);
	}

	// Premultiply for HTML <canvas> compositing when background is transparent.
	outColor = (uTransparentBg != 0) ? vec4(srgb * alpha, alpha) : vec4(srgb, 1.0);
}
`

	const PASSES_FRAG = `${GLSL_HEAD}
in vec2 vUv;

uniform sampler2D uSceneTex;
uniform sampler2D uDofTex;
uniform sampler2D uBloomTex;
uniform sampler2D uFinalTex;
uniform float uFocusDistanceM;
uniform vec2 uViewportRes;

out vec4 outColor;

vec3 linearToSrgb(vec3 lin) {
	vec3 c = clamp(lin, 0.0, 1.0);
	vec3 lo = c * 12.92;
	vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
	return mix(lo, hi, step(vec3(0.0031308), c));
}

vec3 tonemapQuick(vec3 x) {
	return linearToSrgb(x / (1.0 + x * 0.25));
}

void main() {
	vec2 grid = vec2(3.0, 2.0);
	float colF = floor(vUv.x * 3.0);
	float rowF = (vUv.y >= 0.5) ? 0.0 : 1.0;
	int cellIdx = int(rowF) * 3 + int(colF);
	vec2 cellUv = vec2(fract(vUv.x * 3.0), fract(vUv.y * 2.0));

	vec2 pxInCell = cellUv * (uViewportRes / grid);
	vec2 cellSize = uViewportRes / grid;
	if (pxInCell.x < 1.5 || pxInCell.x > cellSize.x - 1.5 ||
		pxInCell.y < 1.5 || pxInCell.y > cellSize.y - 1.5) {
		outColor = vec4(0.14, 0.15, 0.18, 1.0);
		return;
	}

	cellUv.y = (cellUv.y - 0.5) * 1.5 + 0.5;
	if (cellUv.y < 0.0 || cellUv.y > 1.0) {
		outColor = vec4(0.045, 0.050, 0.062, 1.0);
		return;
	}

	vec3 rgb = vec3(0.0);
	if (cellIdx == 0) {
		rgb = tonemapQuick(textureLod(uSceneTex, cellUv, 0.0).rgb);
	} else if (cellIdx == 1) {
		float depth = textureLod(uSceneTex, cellUv, 0.0).a;
		float dNear = max(0.05, uFocusDistanceM * 0.72);
		float dFar = uFocusDistanceM * 1.38;
		float v = 1.0 - clamp((depth - dNear) / max(0.05, dFar - dNear), 0.0, 1.0);
		rgb = vec3(v * 0.92, v * 0.95, v);
	} else if (cellIdx == 2) {
		float coc = textureLod(uDofTex, cellUv, 0.0).a;
		float nearAmt = clamp(-coc, 0.0, 1.0);
		float farAmt = clamp(coc, 0.0, 1.0);
		float cocDist = coc * 18.0;
		float sharpRing = exp(-cocDist * cocDist);
		rgb = vec3(0.10, 0.72, 0.98) * nearAmt +
			  vec3(0.98, 0.54, 0.14) * farAmt +
			  vec3(0.16, 0.92, 0.56) * sharpRing * 0.55;
	} else if (cellIdx == 3) {
		rgb = tonemapQuick(textureLod(uDofTex, cellUv, 0.0).rgb);
	} else if (cellIdx == 4) {
		rgb = linearToSrgb(textureLod(uBloomTex, cellUv, 0.0).rgb * 2.5);
	} else {
		rgb = textureLod(uFinalTex, cellUv, 0.0).rgb;
	}

	outColor = vec4(rgb, 1.0);
}
`

	// ---------------------------------------------------------------------------
	// WebGL2 helpers
	// ---------------------------------------------------------------------------

	function compileShader(gl, type, source, label) {
		const sh = gl.createShader(type)
		gl.shaderSource(sh, source)
		gl.compileShader(sh)
		if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
			const log = gl.getShaderInfoLog(sh) || 'unknown compile error'
			gl.deleteShader(sh)
			throw new Error(`stage3d shader compile (${label}): ${log}`)
		}
		return sh
	}

	function createProgram(gl, vertSrc, fragSrc, label) {
		const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc, `${label}.vert`)
		const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc, `${label}.frag`)
		const prog = gl.createProgram()
		gl.attachShader(prog, vs)
		gl.attachShader(prog, fs)
		gl.linkProgram(prog)
		gl.deleteShader(vs)
		gl.deleteShader(fs)
		if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
			const log = gl.getProgramInfoLog(prog) || 'unknown link error'
			gl.deleteProgram(prog)
			throw new Error(`stage3d shader link (${label}): ${log}`)
		}
		const uniforms = {}
		const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS)
		for (let i = 0; i < count; i++) {
			const info = gl.getActiveUniform(prog, i)
			if (info) uniforms[info.name] = gl.getUniformLocation(prog, info.name)
		}
		return { prog, u: uniforms }
	}

	function createTexture2D(gl, width, height, internalFormat, format, type, filter) {
		const tex = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, tex)
		gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, null)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
		return tex
	}

	function createFramebuffer(gl, attachments) {
		const fbo = gl.createFramebuffer()
		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
		const drawBufs = []
		attachments.forEach((tex, i) => {
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, tex, 0)
			drawBufs.push(gl.COLOR_ATTACHMENT0 + i)
		})
		gl.drawBuffers(drawBufs)
		const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
		gl.bindFramebuffer(gl.FRAMEBUFFER, null)
		if (status !== gl.FRAMEBUFFER_COMPLETE) {
			throw new Error(`stage3d incomplete framebuffer: 0x${status.toString(16)}`)
		}
		return fbo
	}

	function resolveSourceEl(target) {
		if (!target) return null
		if (typeof target === 'string') return document.querySelector(target)
		return target
	}

	// ---------------------------------------------------------------------------
	// Stage3D renderer & timeline controller
	// ---------------------------------------------------------------------------

	const PRESETS = {
		macroReveal: [
			{ frac: 0.0, pos: [-0.34, -0.1, 0.34], target: [-0.08, 0.03, 0], roll: -2.2, focusUv: [0.45, 0.48], fStop: 1.4 },
			{ frac: 0.5, pos: [0.28, -0.06, 1.55], target: [0.0, 0.02, 0], roll: 0.8, focusUv: [0.5, 0.46], fStop: 1.8, ease: 'swap' },
			{ frac: 1.0, pos: [0.0, 0.02, 'fit'], target: [0.0, 0.0, 0], roll: 0.0, focusUv: [0.5, 0.5], fStop: 4.0, ease: 'land' }
		],
		cinematicOrbit: [
			{ frac: 0.0, pos: [-0.68, 0.14, 1.15], target: [0, 0, 0], roll: -1.5, focusUv: [0.42, 0.5], fStop: 2.0 },
			{ frac: 0.5, pos: [0.0, -0.06, 0.92], target: [0, 0, 0], roll: 0.0, focusUv: [0.5, 0.48], fStop: 1.8, ease: 'swap' },
			{ frac: 1.0, pos: [0.68, 0.12, 1.25], target: [0, 0, 0], roll: 1.5, focusUv: [0.58, 0.5], fStop: 2.2, ease: 'land' }
		],
		focusRack: [
			{ frac: 0.0, pos: [-0.52, -0.08, 0.52], target: [0.06, 0.02, 0], roll: -1.8, focusUv: [0.25, 0.5], fStop: 1.2 },
			{ frac: 1.0, pos: [-0.44, -0.05, 0.58], target: [0.12, 0.02, 0], roll: -1.2, focusUv: [0.72, 0.46], fStop: 1.4, ease: 'swap' }
		],
		heroTilt: [
			{ frac: 0.0, pos: [0.0, -0.58, 0.88], target: [0.0, 0.04, 0], roll: 0.0, focusUv: [0.5, 0.42], fStop: 1.8 },
			{ frac: 1.0, pos: [0.0, 0.0, 'fit'], target: [0.0, 0.0, 0], roll: 0.0, focusUv: [0.5, 0.5], fStop: 3.5, ease: 'land' }
		],
		flat: [
			{ frac: 0.0, pos: [0.0, 0.0, 'fit'], target: [0.0, 0.0, 0], roll: 0.0, focusUv: [0.5, 0.5], fStop: 5.6 }
		]
	}

	function createStage3D(canvasTarget, options = {}) {
		const canvas = typeof canvasTarget === 'string' ? document.querySelector(canvasTarget) : canvasTarget
		if (!canvas || canvas.tagName !== 'CANVAS') {
			throw new Error(`Film.stage3d expects a <canvas> element (got ${canvasTarget})`)
		}
		canvas.dataset.stage3d = '1'

		const bgModeName = options.background ?? 'cyclorama'
		const bgMode = BG_MODES[bgModeName] ?? 1
		const transparentBg = bgMode === 2
		const subpixelLayout = SUBPIXEL_MODES[options.subpixel ?? 'rgb'] ?? 1

		// Normalize sources into an ordered list `{ id, el, tex, width, height, lastVideoTime }`.
		const sourceEntries = []
		const sourceMap = new Map()
		const addSource = (id, raw) => {
			const el = resolveSourceEl(raw)
			if (!el) {
				canvas.dataset.stage3dError = `source "${id}" did not resolve to an element`
				return
			}
			if (el.tagName === 'VIDEO') {
				el.dataset.stage3dSource = '1'
				// Keep off-screen video elements decoded by Chromium without showing them on stage.
				if (getComputedStyle(el).display === 'none') {
					Object.assign(el.style, {
						display: 'block',
						position: 'fixed',
						left: '-9999px',
						top: '0',
						width: '2px',
						height: '2px',
						opacity: '0.001',
						pointerEvents: 'none'
					})
				}
			}
			const idx = sourceEntries.length
			sourceEntries.push({ id, el, tex: null, width: 1, height: 1, lastVideoTime: -1, uploaded: false })
			sourceMap.set(id, idx)
		}

		if (options.sources && typeof options.sources === 'object') {
			if (Array.isArray(options.sources)) {
				options.sources.forEach((item, i) => {
					if (item && typeof item === 'object' && 'source' in item) addSource(item.id ?? `s${i}`, item.source)
					else addSource(`s${i}`, item)
				})
			} else {
				for (const [id, src] of Object.entries(options.sources)) addSource(id, src)
			}
		} else if (options.source) {
			addSource('default', options.source)
		}

		if (sourceEntries.length === 0) {
			canvas.dataset.stage3dError = canvas.dataset.stage3dError || 'no source image or video configured'
		}

		const initialId = options.initial ?? sourceEntries[0]?.id ?? 'default'
		const initialIdx = sourceMap.get(initialId) ?? 0
		const stateCues = [{ at: 0, idx: initialIdx, dur: 0, ease: 'none' }]

		const camInit = options.camera ?? {}
		const posInit = Array.isArray(camInit.pos) ? camInit.pos : [camInit.x ?? -0.34, camInit.y ?? -0.1, camInit.z ?? 0.34]
		const tgtInit = Array.isArray(camInit.target) ? camInit.target : [camInit.tx ?? -0.08, camInit.ty ?? 0.03, camInit.tz ?? 0.0]
		const lightPosInit = options.lightPoolPos ?? [0.18, 0.72, 0.95]
		const lightSpreadInit = options.lightPoolSpread ?? [0.85, 0.5]
		const virtualRes = options.virtualRes ?? [1280, 720]
		const focusUvInit = Array.isArray(options.focusUv) ? options.focusUv : null

		// Mutable plain-object state animated directly by GSAP on `film.tl`.
		const state = {
			x: posInit[0],
			y: posInit[1],
			z: posInit[2],
			tx: tgtInit[0],
			ty: tgtInit[1],
			tz: tgtInit[2],
			roll: camInit.roll ?? 0,
			focalLength: options.focalLength ?? 85,
			fStop: options.fStop ?? 1.8,
			focusDistance: options.focusDistance ?? 0.72,
			focusU: focusUvInit ? focusUvInit[0] : 0.5,
			focusV: focusUvInit ? focusUvInit[1] : 0.5,
			useFocusUv: focusUvInit ? 1 : 0,
			maxCoc: options.maxCoc ?? 46,
			subpixelStrength: options.subpixelStrength ?? 0.9,
			subpixelPeak: options.subpixelPeak ?? 1.28,
			pixelGap: options.pixelGap ?? 0.14,
			glassReflectivity: options.glassReflectivity ?? 0.22,
			glassRoughness: options.glassRoughness ?? 0.24,
			lightIntensity: options.lightPoolIntensity ?? 0.34,
			lightX: lightPosInit[0],
			lightY: lightPosInit[1],
			lightZ: lightPosInit[2],
			lightSpreadX: lightSpreadInit[0],
			lightSpreadY: lightSpreadInit[1],
			bloom: options.bloom ?? 0.2,
			bloomThreshold: options.bloomThreshold ?? 0.88,
			bloomRadius: options.bloomRadius ?? 1.25,
			exposure: options.exposure ?? 0.05,
			highlightShoulder: options.highlightShoulder ?? 0.85,
			vignette: options.vignette ?? 0.28,
			grain: options.grain ?? 0.0,
			grainSize: options.grainSize ?? 1.0,
			chromaticAberration: options.chromaticAberration ?? 0.12,
			axialCA: options.axialCA ?? 0.06
		}

		const config = {
			bgMode,
			transparentBg,
			bgColor: parseColorLinear(options.backgroundColor, [0.01, 0.01, 0.012]),
			cycInner: parseColorLinear(options.cycloramaInner, [0.072, 0.076, 0.092]),
			cycOuter: parseColorLinear(options.cycloramaOuter, [0.008, 0.009, 0.013]),
			lightColor: parseColorLinear(options.lightPoolColor, [1.0, 0.97, 0.93]),
			planeWidth: options.planeWidth ?? 1.6,
			cornerRadius: options.cornerRadius ?? 24,
			bezelMm: options.bezel ?? 6,
			virtualRes: [virtualRes[0], virtualRes[1]],
			subpixelLayout,
			seed: (options.seed ?? 1337) >>> 0,
			dofTaps: options.dofTaps ?? 'auto',
			mode: options.mode ?? 'film',
			renderScale: options.renderScale ?? null
		}

		// Initialize WebGL2 context and programs.
		const gl = canvas.getContext('webgl2', {
			alpha: transparentBg,
			antialias: false,
			depth: false,
			stencil: false,
			premultipliedAlpha: true,
			preserveDrawingBuffer: true,
			powerPreference: 'high-performance'
		})

		let renderer = null
		if (!gl) {
			canvas.dataset.stage3dError = 'WebGL2 context is unavailable'
		} else {
			try {
				const cbf = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
				if (!cbf) throw new Error('EXT_color_buffer_float is unavailable')
				const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic') || gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic')
				const maxAniso = anisoExt ? Math.min(16, gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) : 0
				const dbg = gl.getExtension('WEBGL_debug_renderer_info')
				const glRenderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER))
				const isSoftware = /SwiftShader|llvmpipe|Software|Basic Render/i.test(glRenderer)

				const emptyVao = gl.createVertexArray()
				const planeVao = gl.createVertexArray()
				const planeVbo = gl.createBuffer()
				gl.bindVertexArray(planeVao)
				gl.bindBuffer(gl.ARRAY_BUFFER, planeVbo)
				gl.bufferData(gl.ARRAY_BUFFER, 9 * 4 * 4, gl.DYNAMIC_DRAW)
				gl.enableVertexAttribArray(0)
				gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0)
				gl.enableVertexAttribArray(1)
				gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8)
				gl.bindVertexArray(null)

				const fallbackTex = gl.createTexture()
				gl.bindTexture(gl.TEXTURE_2D, fallbackTex)
				gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([20, 22, 26, 255]))
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

				renderer = {
					gl,
					anisoExt,
					maxAniso,
					isSoftware,
					glRenderer,
					emptyVao,
					planeVao,
					planeVbo,
					fallbackTex,
					programs: {
						bg: createProgram(gl, FULLSCREEN_VERT, BG_FRAG, 'bg'),
						win: createProgram(gl, WINDOW_VERT, WINDOW_FRAG, 'window'),
						tileBuild: createProgram(gl, FULLSCREEN_VERT, DOF_TILE_BUILD_FRAG, 'dof_tile_build'),
						tileDilate: createProgram(gl, FULLSCREEN_VERT, DOF_TILE_DILATE_FRAG, 'dof_tile_dilate'),
						dof: createProgram(gl, FULLSCREEN_VERT, DOF_FRAG, 'dof'),
						bloomPre: createProgram(gl, FULLSCREEN_VERT, BLOOM_PREFILTER_FRAG, 'bloom_pre'),
						bloomDown: createProgram(gl, FULLSCREEN_VERT, BLOOM_DOWN_FRAG, 'bloom_down'),
						bloomBlur: createProgram(gl, FULLSCREEN_VERT, BLOOM_BLUR_FRAG, 'bloom_blur'),
						comp: createProgram(gl, FULLSCREEN_VERT, COMPOSITE_FRAG, 'composite'),
						passes: createProgram(gl, FULLSCREEN_VERT, PASSES_FRAG, 'passes')
					},
					fbos: null,
					width: 0,
					height: 0,
					lastPass13Key: '',
					lastPass4Key: ''
				}
			} catch (err) {
				canvas.dataset.stage3dError = err instanceof Error ? err.message : String(err)
			}
		}

		function ensureFbos(width, height) {
			if (!renderer) return false
			if (renderer.fbos && renderer.width === width && renderer.height === height) return true
			const { gl: g } = renderer
			if (renderer.fbos) {
				for (const f of renderer.fbos.allFbos) g.deleteFramebuffer(f)
				for (const t of renderer.fbos.allTex) g.deleteTexture(t)
			}
			const tileW = Math.max(1, Math.ceil(width / 16))
			const tileH = Math.max(1, Math.ceil(height / 16))
			const bqW = Math.max(1, Math.floor(width / 4))
			const bqH = Math.max(1, Math.floor(height / 4))
			const beW = Math.max(1, Math.floor(width / 8))
			const beH = Math.max(1, Math.floor(height / 8))

			const sceneTex = createTexture2D(g, width, height, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR)
			const sceneCovTex = createTexture2D(g, width, height, g.R8, g.RED, g.UNSIGNED_BYTE, g.LINEAR)
			const sceneFbo = createFramebuffer(g, [sceneTex, sceneCovTex])

			const tileTex0 = createTexture2D(g, tileW, tileH, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.NEAREST)
			const tileTex1 = createTexture2D(g, tileW, tileH, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.NEAREST)
			const tileFbo0 = createFramebuffer(g, [tileTex0])
			const tileFbo1 = createFramebuffer(g, [tileTex1])

			const dofTex = createTexture2D(g, width, height, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR)
			const dofCovTex = createTexture2D(g, width, height, g.R8, g.RED, g.UNSIGNED_BYTE, g.LINEAR)
			const dofFbo = createFramebuffer(g, [dofTex, dofCovTex])

			const bqTex0 = createTexture2D(g, bqW, bqH, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR)
			const bqTex1 = createTexture2D(g, bqW, bqH, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR)
			const bqFbo0 = createFramebuffer(g, [bqTex0])
			const bqFbo1 = createFramebuffer(g, [bqTex1])

			const beTex0 = createTexture2D(g, beW, beH, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR)
			const beTex1 = createTexture2D(g, beW, beH, g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR)
			const beFbo0 = createFramebuffer(g, [beTex0])
			const beFbo1 = createFramebuffer(g, [beTex1])

			const finalTex = config.mode === 'passes' ? createTexture2D(g, width, height, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, g.LINEAR) : null
			const finalFbo = finalTex ? createFramebuffer(g, [finalTex]) : null

			renderer.fbos = {
				tileW, tileH, bqW, bqH, beW, beH,
				sceneTex, sceneCovTex, sceneFbo,
				tileTex: [tileTex0, tileTex1], tileFbo: [tileFbo0, tileFbo1],
				dofTex, dofCovTex, dofFbo,
				bqTex: [bqTex0, bqTex1], bqFbo: [bqFbo0, bqFbo1],
				beTex: [beTex0, beTex1], beFbo: [beFbo0, beFbo1],
				finalTex, finalFbo,
				allFbos: [sceneFbo, tileFbo0, tileFbo1, dofFbo, bqFbo0, bqFbo1, beFbo0, beFbo1, ...(finalFbo ? [finalFbo] : [])],
				allTex: [sceneTex, sceneCovTex, tileTex0, tileTex1, dofTex, dofCovTex, bqTex0, bqTex1, beTex0, beTex1, ...(finalTex ? [finalTex] : [])]
			}
			renderer.width = width
			renderer.height = height
			renderer.lastPass13Key = ''
			renderer.lastPass4Key = ''
			return true
		}

		function syncSourceTexture(entry) {
			if (!renderer || !entry?.el) return { tex: renderer?.fallbackTex, w: 1920, h: 1080, key: 'fallback' }
			const { gl: g, anisoExt, maxAniso } = renderer
			const el = entry.el
			const isVideo = el.tagName === 'VIDEO'
			const srcW = isVideo ? el.videoWidth : (el.naturalWidth || el.width || 0)
			const srcH = isVideo ? el.videoHeight : (el.naturalHeight || el.height || 0)
			if (srcW === 0 || srcH === 0 || (isVideo && (el.readyState < 2 || (el.footage && !el.picture)))) {
				return { tex: renderer.fallbackTex, w: 1920, h: 1080, key: 'pending' }
			}
			const videoTime = isVideo ? el.currentTime : 0
			const needsUpload = !entry.uploaded || (isVideo && Math.abs(videoTime - entry.lastVideoTime) > 1e-4)
			if (needsUpload) {
				if (!entry.tex) {
					entry.tex = g.createTexture()
					g.bindTexture(g.TEXTURE_2D, entry.tex)
					g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE)
					g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE)
					g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR)
					g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR)
					if (anisoExt && maxAniso > 1) {
						g.texParameterf(g.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso)
					}
				} else {
					g.bindTexture(g.TEXTURE_2D, entry.tex)
				}
				try {
					g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, 0)
					// In a render the clip's frame is an image beside the element (footage.ts).
					g.texImage2D(g.TEXTURE_2D, 0, g.SRGB8_ALPHA8, g.RGBA, g.UNSIGNED_BYTE, el.picture ?? el)
					g.generateMipmap(g.TEXTURE_2D)
					entry.width = srcW
					entry.height = srcH
					entry.lastVideoTime = videoTime
					entry.uploaded = true
				} catch (err) {
					canvas.dataset.stage3dError = err instanceof Error ? err.message : String(err)
					return { tex: renderer.fallbackTex, w: 1920, h: 1080, key: 'error' }
				}
			}
			const key = isVideo ? `${entry.id}:${videoTime.toFixed(4)}` : `${entry.id}:${srcW}x${srcH}`
			return { tex: entry.tex, w: entry.width, h: entry.height, key }
		}

		function evalStateAt(t) {
			let curr = stateCues[0].idx
			let next = curr
			let mix = 0
			for (let i = 1; i < stateCues.length; i++) {
				const cue = stateCues[i]
				if (t < cue.at) break
				if (cue.dur > 0 && t < cue.at + cue.dur) {
					const raw = Math.max(0, Math.min(1, (t - cue.at) / cue.dur))
					const easeFn = window.gsap?.parseEase?.(cue.ease)
					next = cue.idx
					mix = easeFn ? easeFn(raw) : raw
					break
				}
				curr = cue.idx
				next = cue.idx
				mix = 0
			}
			return { curr, next, mix }
		}

		function primaryPlaneSize() {
			const first = sourceEntries[0]
			const el = first?.el
			const w = el ? (el.videoWidth || el.naturalWidth || el.width || 16) : 16
			const h = el ? (el.videoHeight || el.naturalHeight || el.height || 9) : 9
			const planeW = config.planeWidth
			const planeH = planeW * (h / Math.max(1, w))
			return [planeW, planeH]
		}

		function resolvedDofTaps() {
			if (typeof config.dofTaps === 'number') return Math.max(1, Math.min(256, Math.round(config.dofTaps)))
			const mode = window.FILM_RENDER_MODE || {}
			const sw = renderer?.isSoftware ?? true
			if (mode.draft || mode.preview) return sw ? 32 : 64
			return sw ? 64 : 192
		}

		function resolvedFocusDistance(planeW, planeH) {
			if (state.useFocusUv >= 0.5) {
				return focusDistanceForUv([state.x, state.y, state.z], [state.tx, state.ty, state.tz], state.roll, [state.focusU, state.focusV], planeW, planeH)
			}
			return Math.max(0.05, state.focusDistance)
		}

		function drawFullscreen(prog) {
			const g = renderer.gl
			g.useProgram(prog.prog)
			g.bindVertexArray(renderer.emptyVao)
			g.drawArrays(g.TRIANGLES, 0, 3)
		}

		function render(t, opts = {}) {
			if (!renderer) return
			if (canvas.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return

			const dpr = config.renderScale ?? (window.devicePixelRatio || 1)
			const cssW = canvas.clientWidth || canvas.offsetWidth || innerWidth
			const cssH = canvas.clientHeight || canvas.offsetHeight || innerHeight
			if (cssW <= 0 || cssH <= 0) return

			const maxDim = renderer.gl.getParameter(renderer.gl.MAX_RENDERBUFFER_SIZE) || 4096
			const width = Math.max(2, Math.min(maxDim, Math.round(cssW * dpr)))
			const height = Math.max(2, Math.min(maxDim, Math.round(cssH * dpr)))
			if (canvas.width !== width || canvas.height !== height) {
				canvas.width = width
				canvas.height = height
			}

			try {
				ensureFbos(width, height)
			} catch (err) {
				canvas.dataset.stage3dError = err instanceof Error ? err.message : String(err)
				return
			}

			const { curr: currIdx, next: nextIdx, mix: transitionMix } = evalStateAt(t)
			const currTex = syncSourceTexture(sourceEntries[currIdx])
			const nextTex = transitionMix > 0.001 ? syncSourceTexture(sourceEntries[nextIdx]) : currTex

			const [planeW, planeH] = primaryPlaneSize()
			const aspect = width / Math.max(1, height)
			const eye = [state.x, state.y, state.z]
			const target = [state.tx, state.ty, state.tz]
			const fovY = verticalFovRad(state.focalLength)
			const halfTanY = Math.tan(fovY * 0.5)
			const { view, right, up, fwd } = lookAtWithRoll(eye, target, state.roll)
			const proj = perspectiveMat4(fovY, aspect, NEAR_PLANE_M, FAR_PLANE_M)
			const focusDistanceM = resolvedFocusDistance(planeW, planeH)
			const maxCocPx = state.maxCoc * (height / 1080.0)
			const dofTaps = resolvedDofTaps()
			const fps = window.FILM_RENDER_MODE?.fps ?? 60
			const frameIndex = (opts.frameIndex ?? Math.round(t * fps)) >>> 0

			// Optical cache key for Passes 1-3 (skips heavy shader passes on static holds).
			const pass13Key = [
				width, height, currTex.key, nextTex.key, transitionMix.toFixed(4),
				state.x.toFixed(5), state.y.toFixed(5), state.z.toFixed(5),
				state.tx.toFixed(5), state.ty.toFixed(5), state.tz.toFixed(5),
				state.roll.toFixed(4), state.focalLength.toFixed(3), state.fStop.toFixed(3),
				focusDistanceM.toFixed(5), maxCocPx.toFixed(3), dofTaps,
				state.subpixelStrength.toFixed(3), state.subpixelPeak.toFixed(3), state.pixelGap.toFixed(3),
				state.glassReflectivity.toFixed(3), state.glassRoughness.toFixed(3),
				state.lightIntensity.toFixed(3), state.lightX.toFixed(4), state.lightY.toFixed(4), state.lightZ.toFixed(4),
				state.lightSpreadX.toFixed(3), state.lightSpreadY.toFixed(3),
				state.bloomThreshold.toFixed(3), state.bloomRadius.toFixed(3), state.axialCA.toFixed(3)
			].join('|')

			const grainFrame = state.grain > 0.0001 ? frameIndex : 0
			const pass4Key = [
				pass13Key, state.bloom.toFixed(3), state.exposure.toFixed(3),
				state.highlightShoulder.toFixed(3), state.vignette.toFixed(3),
				state.grain.toFixed(4), state.grainSize.toFixed(2),
				state.chromaticAberration.toFixed(3), grainFrame, config.mode
			].join('|')

			if (pass4Key === renderer.lastPass4Key) return

			const g = renderer.gl
			const f = renderer.fbos
			const p = renderer.programs

			g.disable(g.DEPTH_TEST)
			g.disable(g.CULL_FACE)
			g.disable(g.BLEND)

			const cornerRadiusNorm = config.cornerRadius / Math.max(1, config.virtualRes[1])
			const cornerRadiusM = cornerRadiusNorm * planeH
			const bezelNorm = (config.bezelMm * 0.001) / Math.max(0.01, planeH)

			if (pass13Key !== renderer.lastPass13Key) {
				// PASS 1: Scene HDR (Backdrop + 3D Display Plane)
				g.bindFramebuffer(g.FRAMEBUFFER, f.sceneFbo)
				g.viewport(0, 0, width, height)
				g.useProgram(p.bg.prog)
				g.uniform1i(p.bg.u.uBgMode, config.bgMode)
				g.uniform3fv(p.bg.u.uBgColor, config.bgColor)
				g.uniform3fv(p.bg.u.uCycInner, config.cycInner)
				g.uniform3fv(p.bg.u.uCycOuter, config.cycOuter)
				g.uniform1f(p.bg.u.uAspect, aspect)
				g.uniform1f(p.bg.u.uHalfTanY, halfTanY)
				g.uniform3fv(p.bg.u.uCamPos, eye)
				g.uniform3fv(p.bg.u.uCamRight, right)
				g.uniform3fv(p.bg.u.uCamUp, up)
				g.uniform3fv(p.bg.u.uCamFwd, fwd)
				g.uniform2f(p.bg.u.uPlaneSize, planeW, planeH)
				g.uniform1f(p.bg.u.uCornerRadiusM, cornerRadiusM)
				g.uniform3f(p.bg.u.uLightPoolPos, state.lightX, state.lightY, state.lightZ)
				drawFullscreen(p.bg)

				const clipped = clipQuadToNearPlane(planeW, planeH, view)
				if (clipped.length > 0) {
					g.useProgram(p.win.prog)
					g.activeTexture(g.TEXTURE0)
					g.bindTexture(g.TEXTURE_2D, currTex.tex)
					g.uniform1i(p.win.u.uFrameCurr, 0)
					g.activeTexture(g.TEXTURE1)
					g.bindTexture(g.TEXTURE_2D, nextTex.tex)
					g.uniform1i(p.win.u.uFrameNext, 1)
					g.uniform1f(p.win.u.uTransitionMix, transitionMix)

					g.uniform2f(p.win.u.uPlaneSize, planeW, planeH)
					g.uniformMatrix4fv(p.win.u.uView, false, view)
					g.uniformMatrix4fv(p.win.u.uProj, false, proj)
					g.uniform2f(p.win.u.uVirtualRes, config.virtualRes[0], config.virtualRes[1])
					g.uniform1i(p.win.u.uSubpixelLayout, config.subpixelLayout)
					g.uniform1f(p.win.u.uSubpixelStrength, state.subpixelStrength)
					g.uniform1f(p.win.u.uSubpixelPeak, state.subpixelPeak)
					g.uniform1f(p.win.u.uPixelGap, state.pixelGap)

					g.uniform3fv(p.win.u.uCamPos, eye)
					g.uniform3fv(p.win.u.uCamRight, right)
					g.uniform3fv(p.win.u.uCamUp, up)
					g.uniform3fv(p.win.u.uCamFwd, fwd)
					g.uniform1f(p.win.u.uHalfTanY, halfTanY)
					g.uniform1f(p.win.u.uGlassReflectivity, state.glassReflectivity)
					g.uniform1f(p.win.u.uGlassRoughness, state.glassRoughness)
					g.uniform1f(p.win.u.uLightPoolIntensity, state.lightIntensity)
					g.uniform3f(p.win.u.uLightPoolPos, state.lightX, state.lightY, state.lightZ)
					g.uniform2f(p.win.u.uLightPoolSpread, state.lightSpreadX, state.lightSpreadY)
					g.uniform3fv(p.win.u.uLightPoolColor, config.lightColor)
					g.uniform1f(p.win.u.uCornerRadiusNorm, cornerRadiusNorm)
					g.uniform1f(p.win.u.uCornerRadiusM, cornerRadiusM)
					g.uniform1f(p.win.u.uBezelNorm, bezelNorm)

					g.uniform1i(p.win.u.uBgMode, config.bgMode)
					g.uniform3fv(p.win.u.uBgColor, config.bgColor)
					g.uniform3fv(p.win.u.uCycInner, config.cycInner)
					g.uniform3fv(p.win.u.uCycOuter, config.cycOuter)
					g.uniform2f(p.win.u.uViewportRes, width, height)

					g.bindVertexArray(renderer.planeVao)
					g.bindBuffer(g.ARRAY_BUFFER, renderer.planeVbo)
					g.bufferSubData(g.ARRAY_BUFFER, 0, clipped)
					g.drawArrays(g.TRIANGLES, 0, clipped.length / 4)
				}

				// PASS 2a: 16x16 Tile CoC build
				const focalLengthM = state.focalLength * 0.001
				g.bindFramebuffer(g.FRAMEBUFFER, f.tileFbo[0])
				g.viewport(0, 0, f.tileW, f.tileH)
				g.useProgram(p.tileBuild.prog)
				g.activeTexture(g.TEXTURE0)
				g.bindTexture(g.TEXTURE_2D, f.sceneTex)
				g.uniform1i(p.tileBuild.u.uSceneTex, 0)
				g.activeTexture(g.TEXTURE1)
				g.bindTexture(g.TEXTURE_2D, f.sceneCovTex)
				g.uniform1i(p.tileBuild.u.uCoverageTex, 1)
				g.uniform2i(p.tileBuild.u.uSceneSize, width, height)
				g.uniform1f(p.tileBuild.u.uViewportHeight, height)
				g.uniform1f(p.tileBuild.u.uFocalLengthM, focalLengthM)
				g.uniform1f(p.tileBuild.u.uApertureFstop, state.fStop)
				g.uniform1f(p.tileBuild.u.uFocusDistanceM, focusDistanceM)
				g.uniform1f(p.tileBuild.u.uMaxCocPx, maxCocPx)
				drawFullscreen(p.tileBuild)

				// PASS 2b: Tile CoC dilation
				const tileRadius = Math.max(1, Math.min(8, Math.ceil((maxCocPx * (1.0 + state.axialCA)) / 16.0)))
				g.bindFramebuffer(g.FRAMEBUFFER, f.tileFbo[1])
				g.viewport(0, 0, f.tileW, f.tileH)
				g.useProgram(p.tileDilate.prog)
				g.activeTexture(g.TEXTURE0)
				g.bindTexture(g.TEXTURE_2D, f.tileTex[0])
				g.uniform1i(p.tileDilate.u.uTileSrc, 0)
				g.uniform2i(p.tileDilate.u.uTileSize, f.tileW, f.tileH)
				g.uniform1i(p.tileDilate.u.uTileRadius, tileRadius)
				drawFullscreen(p.tileDilate)

				// PASS 2c: Golden-angle spiral DoF
				g.bindFramebuffer(g.FRAMEBUFFER, f.dofFbo)
				g.viewport(0, 0, width, height)
				g.useProgram(p.dof.prog)
				g.activeTexture(g.TEXTURE0)
				g.bindTexture(g.TEXTURE_2D, f.sceneTex)
				g.uniform1i(p.dof.u.uSceneTex, 0)
				g.activeTexture(g.TEXTURE1)
				g.bindTexture(g.TEXTURE_2D, f.sceneCovTex)
				g.uniform1i(p.dof.u.uCoverageTex, 1)
				g.activeTexture(g.TEXTURE2)
				g.bindTexture(g.TEXTURE_2D, f.tileTex[1])
				g.uniform1i(p.dof.u.uTileTex, 2)
				g.uniform2i(p.dof.u.uTileSize, f.tileW, f.tileH)
				g.uniform2f(p.dof.u.uTexelSize, 1.0 / width, 1.0 / height)
				g.uniform1f(p.dof.u.uViewportHeight, height)
				g.uniform1f(p.dof.u.uFocalLengthM, focalLengthM)
				g.uniform1f(p.dof.u.uApertureFstop, state.fStop)
				g.uniform1f(p.dof.u.uFocusDistanceM, focusDistanceM)
				g.uniform1f(p.dof.u.uMaxCocPx, maxCocPx)
				g.uniform1i(p.dof.u.uTapCount, dofTaps)
				g.uniform1f(p.dof.u.uAxialCA, state.axialCA)
				g.uniform1i(p.dof.u.uTransparentBg, config.transparentBg ? 1 : 0)
				drawFullscreen(p.dof)

				// PASS 3: Dual-tier bloom (1/4 Karis prefilter + 1/4 & 1/8 separable Gaussian)
				g.bindFramebuffer(g.FRAMEBUFFER, f.bqFbo[0])
				g.viewport(0, 0, f.bqW, f.bqH)
				g.useProgram(p.bloomPre.prog)
				g.activeTexture(g.TEXTURE0)
				g.bindTexture(g.TEXTURE_2D, f.dofTex)
				g.uniform1i(p.bloomPre.u.uDofTex, 0)
				g.uniform2f(p.bloomPre.u.uSrcTexelSize, 1.0 / width, 1.0 / height)
				g.uniform1f(p.bloomPre.u.uThreshold, state.bloomThreshold)
				drawFullscreen(p.bloomPre)

				const blurStep = Math.max(0.5, Math.min(1.5, state.bloomRadius))
				const runBlur = (fboPair, texPair, bw, bh, passes) => {
					g.viewport(0, 0, bw, bh)
					g.useProgram(p.bloomBlur.prog)
					g.uniform1i(p.bloomBlur.u.uSrcTex, 0)
					for (let k = 0; k < passes; k++) {
						g.bindFramebuffer(g.FRAMEBUFFER, fboPair[1])
						g.activeTexture(g.TEXTURE0)
						g.bindTexture(g.TEXTURE_2D, texPair[0])
						g.uniform2f(p.bloomBlur.u.uDirection, blurStep / bw, 0)
						drawFullscreen(p.bloomBlur)

						g.bindFramebuffer(g.FRAMEBUFFER, fboPair[0])
						g.activeTexture(g.TEXTURE0)
						g.bindTexture(g.TEXTURE_2D, texPair[1])
						g.uniform2f(p.bloomBlur.u.uDirection, 0, blurStep / bh)
						drawFullscreen(p.bloomBlur)
					}
				}
				runBlur(f.bqFbo, f.bqTex, f.bqW, f.bqH, 2)

				g.bindFramebuffer(g.FRAMEBUFFER, f.beFbo[0])
				g.viewport(0, 0, f.beW, f.beH)
				g.useProgram(p.bloomDown.prog)
				g.activeTexture(g.TEXTURE0)
				g.bindTexture(g.TEXTURE_2D, f.bqTex[0])
				g.uniform1i(p.bloomDown.u.uSrcTex, 0)
				g.uniform2f(p.bloomDown.u.uSrcTexelSize, 1.0 / f.bqW, 1.0 / f.bqH)
				drawFullscreen(p.bloomDown)

				runBlur(f.beFbo, f.beTex, f.beW, f.beH, 3)

				renderer.lastPass13Key = pass13Key
			}

			// PASS 4: Filmic Composite & Grade (direct to default canvas unless mode === 'passes')
			const compositeTarget = config.mode === 'passes' ? f.finalFbo : null
			g.bindFramebuffer(g.FRAMEBUFFER, compositeTarget)
			g.viewport(0, 0, width, height)
			g.useProgram(p.comp.prog)
			g.activeTexture(g.TEXTURE0)
			g.bindTexture(g.TEXTURE_2D, f.dofTex)
			g.uniform1i(p.comp.u.uDofTex, 0)
			g.activeTexture(g.TEXTURE1)
			g.bindTexture(g.TEXTURE_2D, f.dofCovTex)
			g.uniform1i(p.comp.u.uDofCovTex, 1)
			g.activeTexture(g.TEXTURE2)
			g.bindTexture(g.TEXTURE_2D, f.bqTex[0])
			g.uniform1i(p.comp.u.uBloomTightTex, 2)
			g.activeTexture(g.TEXTURE3)
			g.bindTexture(g.TEXTURE_2D, f.beTex[0])
			g.uniform1i(p.comp.u.uBloomWideTex, 3)
			g.uniform1f(p.comp.u.uBloomIntensity, state.bloom)
			g.uniform1f(p.comp.u.uExposureEv, state.exposure)
			g.uniform1f(p.comp.u.uHighlightShoulder, state.highlightShoulder)
			g.uniform1f(p.comp.u.uVignette, state.vignette)
			g.uniform1f(p.comp.u.uGrainAmount, state.grain)
			g.uniform1f(p.comp.u.uGrainSize, state.grainSize)
			g.uniform1f(p.comp.u.uChromaticAberration, state.chromaticAberration)
			g.uniform1ui(p.comp.u.uFrameIndex, grainFrame)
			g.uniform1ui(p.comp.u.uSeed, config.seed)
			g.uniform1i(p.comp.u.uTransparentBg, config.transparentBg ? 1 : 0)
			g.uniform1f(p.comp.u.uAspect, aspect)
			drawFullscreen(p.comp)

			if (config.mode === 'passes') {
				g.bindFramebuffer(g.FRAMEBUFFER, null)
				g.viewport(0, 0, width, height)
				g.useProgram(p.passes.prog)
				g.activeTexture(g.TEXTURE0)
				g.bindTexture(g.TEXTURE_2D, f.sceneTex)
				g.uniform1i(p.passes.u.uSceneTex, 0)
				g.activeTexture(g.TEXTURE1)
				g.bindTexture(g.TEXTURE_2D, f.dofTex)
				g.uniform1i(p.passes.u.uDofTex, 1)
				g.activeTexture(g.TEXTURE2)
				g.bindTexture(g.TEXTURE_2D, f.bqTex[0])
				g.uniform1i(p.passes.u.uBloomTex, 2)
				g.activeTexture(g.TEXTURE3)
				g.bindTexture(g.TEXTURE_2D, f.finalTex)
				g.uniform1i(p.passes.u.uFinalTex, 3)
				g.uniform1f(p.passes.u.uFocusDistanceM, focusDistanceM)
				g.uniform2f(p.passes.u.uViewportRes, width, height)
				drawFullscreen(p.passes)
			}

			g.bindVertexArray(null)
			g.flush()
			renderer.lastPass4Key = pass4Key
		}

		/** Maps ergonomic pose options onto flat `state` properties for GSAP tweens. */
		function expandPose(pose) {
			const vars = {}
			const [planeW, planeH] = primaryPlaneSize()
			const cssW = canvas.clientWidth || canvas.offsetWidth || innerWidth
			const cssH = canvas.clientHeight || canvas.offsetHeight || innerHeight
			const aspect = cssW / Math.max(1, cssH)

			if (Array.isArray(pose.pos)) {
				vars.x = pose.pos[0]
				vars.y = pose.pos[1]
				vars.z = pose.pos[2] === 'fit' ? fitDistance(planeW, planeH, pose.focalLength ?? state.focalLength, aspect, pose.fill ?? 0.85) : pose.pos[2]
			}
			if (Array.isArray(pose.target)) {
				vars.tx = pose.target[0]
				vars.ty = pose.target[1]
				vars.tz = pose.target[2]
			}
			if (Array.isArray(pose.focusUv)) {
				vars.focusU = pose.focusUv[0]
				vars.focusV = pose.focusUv[1]
				vars.useFocusUv = 1
			} else if (pose.focusDistance !== undefined) {
				vars.focusDistance = pose.focusDistance
				vars.useFocusUv = 0
			}
			if (Array.isArray(pose.lightPoolPos)) {
				vars.lightX = pose.lightPoolPos[0]
				vars.lightY = pose.lightPoolPos[1]
				vars.lightZ = pose.lightPoolPos[2]
			}
			const direct = [
				'x', 'y', 'z', 'tx', 'ty', 'tz', 'roll', 'focalLength', 'fStop',
				'maxCoc', 'subpixelStrength', 'subpixelPeak', 'pixelGap',
				'glassReflectivity', 'glassRoughness', 'lightIntensity',
				'lightX', 'lightY', 'lightZ', 'bloom', 'bloomThreshold', 'bloomRadius',
				'exposure', 'highlightShoulder', 'vignette', 'grain', 'grainSize',
				'chromaticAberration', 'axialCA'
			]
			for (const key of direct) {
				if (pose[key] !== undefined) vars[key] = pose[key]
			}
			return vars
		}

		const stage = {
			canvas,
			state,
			config,
			render,
			/** Fast non-GL fingerprint of camera + media state at film time `t` for `lint.js`. */
			fingerprint(t) {
				const { curr, next, mix } = evalStateAt(t)
				const entry = sourceEntries[curr]
				let vid = ''
				if (entry?.el?.tagName === 'VIDEO') {
					const { start, from = 0, rate = 1, until = Infinity } = entry.el.dataset
					if (start !== undefined) {
						const clipT = Math.min((t - Number(start)) * Number(rate) + Number(from), Number(until), entry.el.duration || Infinity)
						vid = Math.max(clipT, 0).toFixed(2)
					} else {
						vid = entry.el.currentTime.toFixed(2)
					}
				}
				return `${curr}:${next}:${mix.toFixed(2)}:${state.x.toFixed(3)},${state.y.toFixed(3)},${state.z.toFixed(3)},${state.tx.toFixed(3)},${state.ty.toFixed(3)},${state.roll.toFixed(2)},${state.focalLength.toFixed(1)},${state.fStop.toFixed(2)},${state.focusDistance.toFixed(3)},${state.focusU.toFixed(3)},${state.focusV.toFixed(3)},${vid}`
			},
			/** Spans and cuts contributed by screen transitions or animated film grain for static-frame dedup. */
			activeSpans(duration) {
				const spans = []
				const cuts = []
				if (state.grain > 0.0001) spans.push([0, duration])
				for (let i = 1; i < stateCues.length; i++) {
					const c = stateCues[i]
					if (c.dur > 0) spans.push([c.at, Math.min(duration, c.at + c.dur)])
					else cuts.push(c.at)
				}
				return { spans, cuts }
			},
			/** Returns the Z distance that frames the display flat at `fill` of the viewport. */
			fitDistance(fill = 0.85) {
				const [planeW, planeH] = primaryPlaneSize()
				const cssW = canvas.clientWidth || canvas.offsetWidth || innerWidth
				const cssH = canvas.clientHeight || canvas.offsetHeight || innerHeight
				return fitDistance(planeW, planeH, state.focalLength, cssW / Math.max(1, cssH), fill)
			},
			/** Tweens camera, lens or lighting properties on `tl` (use `dur: 0` for a hard cut). */
			move(tl, at, pose, { dur = 1.2, ease = 'swap' } = {}) {
				const vars = expandPose(pose)
				const discrete = {}
				if ('useFocusUv' in vars) {
					discrete.useFocusUv = vars.useFocusUv
					delete vars.useFocusUv
				}
				if (Object.keys(discrete).length > 0) tl.set(state, discrete, at)
				if (Object.keys(vars).length === 0) return stage
				if (dur <= 0) tl.set(state, vars, at)
				else tl.to(state, { ...vars, duration: dur, ease }, at)
				return stage
			},
			/** Switches or crossfades the displayed screen source at `at` (scrub-safe in any direction). */
			cut(tl, at, sourceId, { dur = 0, ease = 'swap' } = {}) {
				const idx = sourceMap.get(sourceId)
				if (idx === undefined) throw new Error(`stage3d.cut: unknown source "${sourceId}" (have: ${[...sourceMap.keys()].join(', ')})`)
				stateCues.push({ at, idx, dur, ease })
				stateCues.sort((a, b) => a.at - b.at)
				return stage
			},
			/** Applies a curated camera choreography (`macroReveal`, `cinematicOrbit`, `focusRack`, `heroTilt`, `flat`). */
			preset(tl, name, from = 0, dur = 4, { fill = 0.85 } = {}) {
				const keys = PRESETS[name]
				if (!keys) throw new Error(`stage3d.preset: unknown preset "${name}" (have: ${Object.keys(PRESETS).join(', ')})`)
				for (let i = 0; i < keys.length; i++) {
					const kf = keys[i]
					const pose = { ...kf, fill }
					if (i === 0) {
						stage.move(tl, from, pose, { dur: 0 })
					} else {
						const prevAt = from + keys[i - 1].frac * dur
						const nextAt = from + kf.frac * dur
						stage.move(tl, prevAt, pose, { dur: Math.max(0.05, nextAt - prevAt), ease: kf.ease ?? 'swap' })
					}
				}
				return stage
			}
		}

		canvas._stage3d = stage
		if (window.film) {
			window.film._stages3d ??= []
			window.film._stages3d.push(stage)
		}
		if (options.preset && window.film?.tl) {
			const [from = 0, dur = 4] = Array.isArray(options.presetRange) ? options.presetRange : [0, options.presetDur ?? 4]
			stage.preset(window.film.tl, options.preset, from, dur)
		}
		return stage
	}

	window.Film = window.Film || {}
	window.Film.stage3d = createStage3D
	window.Film._stage3dMath = {
		parseColorLinear,
		verticalFovRad,
		perspectiveMat4,
		lookAtWithRoll,
		planePointFromUv,
		focusDistanceForUv,
		computeSignedCocRadiusPx,
		fitDistance,
		clipQuadToNearPlane
	}
})()
