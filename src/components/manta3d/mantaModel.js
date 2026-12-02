// Modelo procedural da arraia (malha paramétrica + cauda/lobos tubulares) e materiais.
// Nenhum asset externo: geometria, texturas e ambiente são gerados em tempo de carregamento.
import * as THREE from 'three';

export const HALF_SPAN = 2.15;

/* ---------------------------- planforma ---------------------------- */
const leadEdge = (ax) =>
    0.92 - 0.30 * ax - 0.72 * Math.pow(ax, 2.6) - 0.07 * Math.exp(-(ax * ax) / 0.012);
const trailEdge = (ax) => -0.86 + 0.10 * Math.pow(ax, 1.4) + 0.52 * Math.pow(ax, 3.0);

export function buildMantaBody(spanSegs = 104, chordSegs = 46) {
    const cols = spanSegs + 1;
    const rows = chordSegs + 1;
    const layerSize = cols * rows;
    const count = layerSize * 2;
    const pos = new Float32Array(count * 3);
    const deform = new Float32Array(count * 4);
    const belly = new Float32Array(count);
    const index = [];
    let k = 0;

    for (let layer = 0; layer < 2; layer++) {
        for (let i = 0; i < cols; i++) {
            const nx = (i / spanSegs) * 2 - 1;
            const ax = Math.abs(nx);
            const zL = leadEdge(ax);
            const zT = trailEdge(ax);
            const bodyProfile = Math.pow(Math.max(0, 1 - Math.pow(ax, 1.6)), 0.8);
            const dihedral = 0.06 * ax * ax;
            for (let j = 0; j < rows; j++) {
                const t = j / chordSegs;
                const z = zL + (zT - zL) * t;
                const h = 0.17 * bodyProfile * Math.pow(Math.sin(Math.PI * Math.pow(t, 0.8)), 0.7);
                const y = (layer === 0 ? h * (1 + 0.18 * (1 - t)) : -h * 0.40) + dihedral;
                pos[k * 3] = nx * HALF_SPAN;
                pos[k * 3 + 1] = y;
                pos[k * 3 + 2] = z;
                deform[k * 4] = ax;
                deform[k * 4 + 1] = t;
                deform[k * 4 + 2] = 0;
                deform[k * 4 + 3] = 0;
                belly[k] = layer;
                k++;
            }
        }
    }

    for (let i = 0; i < spanSegs; i++) {
        for (let j = 0; j < chordSegs; j++) {
            const a = i * rows + j;
            const b = a + rows;
            const c = a + 1;
            const d = b + 1;
            // dorsal (normais para cima)
            index.push(a, b, c, b, d, c);
            // ventral (normais para baixo)
            const a2 = layerSize + a, b2 = layerSize + b, c2 = layerSize + c, d2 = layerSize + d;
            index.push(a2, c2, b2, b2, c2, d2);
        }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aDeform', new THREE.BufferAttribute(deform, 4));
    g.setAttribute('aBelly', new THREE.BufferAttribute(belly, 1));
    g.setIndex(index);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
}

export function buildTube(points, radiusFn, segs, radial, kind, flattenY = 1) {
    const curve = new THREE.CatmullRomCurve3(points, false, 'catmullrom', 0.5);
    const frames = curve.computeFrenetFrames(segs, false);
    const pos = [];
    const deform = [];
    const belly = [];
    const index = [];

    for (let i = 0; i <= segs; i++) {
        const p = i / segs;
        const c = curve.getPointAt(p);
        const N = frames.normals[i];
        const B = frames.binormals[i];
        const r = Math.max(0.0035, radiusFn(p));
        for (let j = 0; j <= radial; j++) {
            const a = (j / radial) * Math.PI * 2;
            const cn = Math.cos(a) * r;
            const bn = Math.sin(a) * r * flattenY;
            pos.push(c.x + N.x * cn + B.x * bn, c.y + N.y * cn + B.y * bn, c.z + N.z * cn + B.z * bn);
            deform.push(0, 0, kind === 'tail' ? p : 0, kind === 'horn' ? p : 0);
            belly.push(0.5);
        }
    }
    const ring = radial + 1;
    for (let i = 0; i < segs; i++) {
        for (let j = 0; j < radial; j++) {
            const a = i * ring + j;
            const b = a + ring;
            const c = a + 1;
            const d = b + 1;
            index.push(a, c, b, b, c, d);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aDeform', new THREE.Float32BufferAttribute(deform, 4));
    g.setAttribute('aBelly', new THREE.Float32BufferAttribute(belly, 1));
    g.setIndex(index);
    g.computeVertexNormals();
    return g;
}

export const buildTail = () => buildTube([
    new THREE.Vector3(0, -0.015, -0.80),
    new THREE.Vector3(0, -0.05, -1.55),
    new THREE.Vector3(0, -0.10, -2.35),
    new THREE.Vector3(0, -0.16, -3.30),
], (p) => 0.052 * Math.pow(1 - p, 1.3) + 0.004, 48, 8, 'tail');

export const buildHorn = (side) => buildTube([
    new THREE.Vector3(side * 0.26, -0.03, 0.84),
    new THREE.Vector3(side * 0.31, -0.06, 1.01),
    new THREE.Vector3(side * 0.26, -0.03, 1.14),
    new THREE.Vector3(side * 0.15, 0.02, 1.20),
], (p) => 0.078 * (1 - p) + 0.016, 24, 8, 'horn', 0.45);

/** Posição local da ponta da asa — mesma matemática do vertex shader (esteiras coerentes). */
export function mantaTipLocal(side, phase, amp, turb, time, out) {
    const chord = 0.5;
    const lag = 1.35 + 0.55 * chord;
    const tb = turb * (0.35 * Math.sin(time * 0.7 + 3.1) + 0.25 * Math.sin(time * 1.13 + chord * 4.7));
    const w = phase - lag + tb * 0.35;
    const wave = Math.sin(w) + 0.14 * Math.sin(2 * w - 0.85) + 0.05 * Math.sin(3 * w - 1.9);
    const flap = amp * 0.62 * wave * (1 + 0.18 * tb);
    const heave = 0.03 * amp * Math.sin(phase - 0.55);
    return out.set(side * HALF_SPAN, flap + heave + 0.06, -0.17);
}

/* ------------------------------ GLSL ------------------------------- */
export const CAUSTIC_GLSL = `
float mCaustic(vec2 p, float t){
    vec2 i = p; float c = 1.0; const float inten = 0.005;
    for (int n = 0; n < 4; n++) {
        float tt = t * (1.0 - (3.5 / float(n + 1)));
        i = p + vec2(cos(tt - i.x) + sin(tt + i.y), sin(tt - i.y) + cos(tt + i.x));
        c += 1.0 / length(vec2(p.x / (sin(i.x + tt) / inten), p.y / (cos(i.y + tt) / inten)));
    }
    c /= 4.0; c = 1.17 - pow(c, 1.4);
    return pow(abs(c), 8.0);
}
float mHash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
`;

const SPAN_GLSL = HALF_SPAN.toFixed(4);

const MANTA_VERT_HEAD = `
uniform float uPhase; uniform float uAmp; uniform float uTurb; uniform float uTime;
attribute vec4 aDeform; attribute float aBelly;
varying vec3 vLocal; varying vec3 vWorldPos; varying float vBelly;
`;

const MANTA_VERT_NORMAL = `
{
    float sp = aDeform.x; float ch = aDeform.y;
    float fx = pow(smoothstep(0.10, 1.0, sp), 1.35);
    float lag = 1.35 * pow(sp, 0.92) + 0.55 * ch;
    float w = uPhase - lag;
    float dLag = 1.242 * pow(max(sp, 0.02), -0.08);
    float dFdx = -uAmp * 0.62 * fx * (cos(w) + 0.28 * cos(2.0 * w - 0.85)) * dLag / ${SPAN_GLSL};
    float dFdz = uAmp * 0.62 * fx * cos(w) * 0.39;
    if (aDeform.z + aDeform.w < 0.5) {
        objectNormal = normalize(objectNormal + vec3(-dFdx * sign(position.x + 1e-5), 0.0, -dFdz));
    }
}
`;

const MANTA_VERT_BODY = `
{
    float sp = aDeform.x; float ch = aDeform.y;
    float tailP = aDeform.z; float hornP = aDeform.w;
    float fx = pow(smoothstep(0.10, 1.0, sp), 1.35);
    float lag = 1.35 * pow(sp, 0.92) + 0.55 * ch;
    float tb = uTurb * (0.35 * sin(uTime * 0.7 + sp * 3.1) + 0.25 * sin(uTime * 1.13 + ch * 4.7));
    float w = uPhase - lag + tb * 0.35;
    float wave = sin(w) + 0.14 * sin(2.0 * w - 0.85) + 0.05 * sp * sin(3.0 * w - 1.9);
    float flap = uAmp * (0.62 * fx * wave * (1.0 + 0.18 * tb) + 0.06 * sin(uPhase - 0.4) * (1.0 - fx));
    float heave = 0.10 * uAmp * sin(uPhase - 0.55) * (1.0 - fx * 0.7);
    transformed.y += flap + heave;
    transformed.z += -0.05 * uAmp * cos(w) * fx;
    transformed.x += 0.02 * uAmp * fx * sin(uPhase * 0.5) * sign(position.x + 1e-5);
    transformed.x += tailP * tailP * 0.40 * sin(uPhase * 0.9 - 3.1 * tailP) * uAmp;
    transformed.y += tailP * tailP * 0.18 * sin(uPhase * 0.9 - 2.4 * tailP - 0.6) * uAmp;
    transformed.y += hornP * hornP * 0.06 * sin(uPhase * 0.5 + 1.2) * uAmp;
    transformed.x += hornP * hornP * 0.04 * sin(uPhase * 0.5 + 0.6) * uAmp * sign(position.x + 1e-5);
    vLocal = position;
    vBelly = aBelly;
    vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
}
`;

const MANTA_FRAG_HEAD = `
uniform vec3 uDorsal; uniform vec3 uVentral; uniform vec3 uAccent; uniform vec3 uCausticColor;
uniform float uCaustics; uniform float uRim; uniform float uTime; uniform float uPattern;
varying vec3 vLocal; varying vec3 vWorldPos; varying float vBelly;
${CAUSTIC_GLSL}
`;

const MANTA_FRAG_COLOR = `
{
    float dorsal = 1.0 - smoothstep(0.35, 0.65, vBelly);
    float ventral = smoothstep(0.35, 0.65, vBelly);
    vec3 base = mix(uDorsal, uVentral, ventral);
    vec2 xz = vLocal.xz;
    float spanN = abs(xz.x) / ${SPAN_GLSL};
    base *= mix(1.0, 0.66, smoothstep(0.45, 1.0, spanN) * dorsal);
    base *= 1.0 - 0.07 * mHash(floor(xz * 16.0)) * dorsal;

    float blaze = 0.0;
    for (int s = 0; s < 2; s++) {
        float sx = s == 0 ? 1.0 : -1.0;
        vec2 q = xz - vec2(0.56 * sx, 0.40);
        float ca = cos(0.42 * sx), sa = sin(0.42 * sx);
        q = mat2(ca, -sa, sa, ca) * q;
        blaze += smoothstep(1.0, 0.52, length(q / vec2(0.42, 0.24)));
        float stripe = smoothstep(0.095, 0.028, abs(abs(xz.x) - (0.56 - (xz.y - 0.40) * 0.92)));
        blaze += stripe * smoothstep(0.38, 0.46, xz.y) * smoothstep(0.82, 0.66, xz.y) * 0.85;
    }
    base = mix(base, uVentral * 1.05, clamp(blaze, 0.0, 1.0) * dorsal * 0.94 * uPattern);

    float gRegion = smoothstep(0.54, 0.44, abs(xz.x)) * smoothstep(-0.40, -0.28, xz.y) * smoothstep(0.40, 0.28, xz.y);
    float zz = xz.y + 0.20 * pow(abs(xz.x) / 0.52, 2.0);
    float slit = smoothstep(0.12, 0.045, abs(fract(zz * 6.2) - 0.5)) * gRegion * ventral;
    base *= 1.0 - 0.36 * slit * uPattern;

    float mouth = smoothstep(0.70, 0.82, xz.y) * smoothstep(0.34, 0.24, abs(xz.x)) * ventral;
    base *= 1.0 - 0.52 * mouth * uPattern;
    diffuseColor.rgb = base;
}
`;

const MANTA_FRAG_EMISSIVE = `
{
    float dorsal = 1.0 - smoothstep(0.35, 0.65, vBelly);
    float c = mCaustic(vWorldPos.xz * 0.55 + vec2(uTime * 0.05, uTime * 0.03), uTime * 0.6);
    totalEmissiveRadiance += uCausticColor * c * uCaustics * 0.42 * dorsal;
    float fres = pow(1.0 - abs(dot(normalize(vNormal), normalize(vViewPosition))), 3.0);
    totalEmissiveRadiance += uAccent * fres * uRim;
}
`;

export function makeMantaMaterial(uniforms) {
    const mat = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.46,
        metalness: 0.04,
        clearcoat: 0.6,
        clearcoatRoughness: 0.32,
        iridescence: 0.45,
        iridescenceIOR: 1.35,
        envMapIntensity: 0.9,
        side: THREE.FrontSide,
    });
    mat.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, uniforms);
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\n' + MANTA_VERT_HEAD)
            .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n' + MANTA_VERT_NORMAL)
            .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + MANTA_VERT_BODY);
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', '#include <common>\n' + MANTA_FRAG_HEAD)
            .replace('#include <color_fragment>', '#include <color_fragment>\n' + MANTA_FRAG_COLOR)
            .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n' + MANTA_FRAG_EMISSIVE);
    };
    mat.customProgramCacheKey = () => 'arraia-manta-v3';
    return mat;
}

export function makeFloorMaterial(uniforms) {
    const mat = new THREE.MeshStandardMaterial({ color: 0x0a1226, roughness: 0.97, metalness: 0, envMapIntensity: 0.3 });
    mat.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, uniforms);
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform float uTime; uniform float uCaustics; uniform vec3 uCausticColor; uniform vec3 uSand;\nvarying vec3 vWorldPos;\n' + CAUSTIC_GLSL)
            .replace('#include <color_fragment>', `#include <color_fragment>
            {
                float rip = 0.5 + 0.5 * sin(vWorldPos.x * 2.1 + sin(vWorldPos.z * 0.6) * 1.6);
                diffuseColor.rgb = mix(diffuseColor.rgb, uSand, 0.55 + 0.25 * rip);
            }`)
            .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
            {
                float fade = smoothstep(32.0, 4.0, length(vWorldPos.xz));
                float c = mCaustic(vWorldPos.xz * 0.34 + vec2(uTime * 0.04, uTime * 0.025), uTime * 0.55);
                totalEmissiveRadiance += uCausticColor * c * uCaustics * 0.55 * fade;
                totalEmissiveRadiance += vec3(0.014) * mHash(floor(vWorldPos.xz * 3.0)) * fade;
            }`);
    };
    mat.customProgramCacheKey = () => 'arraia-floor-v3';
    return mat;
}

export function makeBackdropMaterial(uniforms) {
    return new THREE.ShaderMaterial({
        side: THREE.BackSide, depthWrite: false, fog: false, uniforms,
        vertexShader: `varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `
            uniform vec3 uTop; uniform vec3 uBottom; uniform vec3 uSunColor; uniform vec3 uSunDir; uniform float uTime;
            varying vec3 vDir;
            void main(){
                vec3 d = normalize(vDir);
                float h = d.y * 0.5 + 0.5;
                vec3 col = mix(uBottom, uTop, pow(h, 1.35));
                float sun = pow(max(dot(d, normalize(uSunDir)), 0.0), 22.0);
                col += uSunColor * sun * 0.85;
                col += uTop * 0.07 * sin(d.x * 3.4 + uTime * 0.05) * h;
                col += uTop * 0.04 * sin(d.z * 2.1 - uTime * 0.03) * h;
                gl_FragColor = vec4(col, 1.0);
            }`,
    });
}

export function makeRayMaterial(uniforms) {
    return new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide, fog: false, uniforms,
        vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `
            uniform float uTime; uniform float uIntensity; uniform vec3 uColor; varying vec2 vUv;
            void main(){
                float edge = smoothstep(0.0, 0.38, vUv.x) * smoothstep(1.0, 0.62, vUv.x);
                float vert = smoothstep(0.0, 0.22, vUv.y) * smoothstep(1.0, 0.5, vUv.y);
                float bands = 0.55 + 0.45 * sin(uTime * 0.33 + vUv.y * 4.2 + vUv.x * 2.4);
                float flick = 0.85 + 0.15 * sin(uTime * 0.9 + vUv.x * 7.0);
                gl_FragColor = vec4(uColor, edge * vert * bands * flick * uIntensity * 0.36);
            }`,
    });
}

export function makeSnowMaterial(uniforms) {
    return new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, fog: false, uniforms,
        vertexShader: `
            attribute vec4 aSeed; uniform float uTime; uniform float uPR; varying float vA;
            void main(){
                vec3 p = position;
                p.y = mod(p.y - uTime * (0.20 + aSeed.x * 0.34), 15.0);
                p.x += sin(uTime * 0.28 + aSeed.y * 6.283) * 0.5;
                p.z += cos(uTime * 0.22 + aSeed.z * 6.283) * 0.5;
                vec4 mv = modelViewMatrix * vec4(p, 1.0);
                gl_PointSize = (1.5 + aSeed.w * 2.6) * uPR * (120.0 / max(1.0, -mv.z));
                vA = 0.28 + 0.72 * aSeed.w;
                gl_Position = projectionMatrix * mv;
            }`,
        fragmentShader: `
            uniform vec3 uColor; uniform float uOpacity; varying float vA;
            void main(){
                float d = length(gl_PointCoord - 0.5);
                gl_FragColor = vec4(uColor, smoothstep(0.5, 0.1, d) * vA * uOpacity);
            }`,
    });
}

export function makeBurstMaterial(uniforms) {
    return new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, fog: false, uniforms,
        vertexShader: `
            attribute vec4 aSeed; uniform float uT; uniform float uPR; uniform vec3 uOrigin; varying float vA;
            void main(){
                float t = clamp(uT, 0.0, 1.0);
                vec3 p = uOrigin + vec3(aSeed.x, 0.0, aSeed.z) * (0.45 + t * 1.7)
                    + vec3(sin(t * 9.0 + aSeed.w * 6.283) * 0.13, t * (1.5 + aSeed.y * 1.6), cos(t * 7.0 + aSeed.w * 4.0) * 0.13);
                vec4 mv = modelViewMatrix * vec4(p, 1.0);
                gl_PointSize = (2.0 + aSeed.w * 3.0) * uPR * (120.0 / max(1.0, -mv.z));
                vA = sin(3.14159 * t) * (0.35 + 0.65 * aSeed.w);
                gl_Position = projectionMatrix * mv;
            }`,
        fragmentShader: `
            uniform vec3 uColor; varying float vA;
            void main(){
                vec2 q = gl_PointCoord - 0.5;
                float d = length(q);
                float ring = smoothstep(0.5, 0.42, d) * smoothstep(0.29, 0.40, d);
                float glint = smoothstep(0.15, 0.02, length(q - vec2(-0.12, 0.12)));
                gl_FragColor = vec4(uColor, (ring * 0.85 + glint) * vA);
            }`,
    });
}

export function makeTrailMaterial(uniforms) {
    return new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide, fog: false, uniforms,
        vertexShader: `
            attribute float aAge; attribute float aSide;
            varying float vAge; varying float vSide;
            void main(){ vAge = aAge; vSide = aSide; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `
            uniform vec3 uColorA; uniform vec3 uColorB; uniform float uOpacity;
            varying float vAge; varying float vSide;
            void main(){
                float fade = pow(1.0 - vAge, 1.45);
                float edge = 1.0 - vSide * vSide;
                float a = fade * edge * uOpacity;
                gl_FragColor = vec4(mix(uColorA, uColorB, vAge), a);
            }`,
    });
}

export const GradeShader = {
    uniforms: {
        tDiffuse: { value: null },
        uTime: { value: 0 },
        uAmount: { value: 0.6 },
    },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
        uniform sampler2D tDiffuse; uniform float uTime; uniform float uAmount; varying vec2 vUv;
        void main(){
            vec2 d = vUv - 0.5;
            float r2 = dot(d, d);
            vec2 off = d * (0.0035 * uAmount) * r2 * 4.0;
            vec3 col;
            col.r = texture2D(tDiffuse, vUv + off).r;
            col.g = texture2D(tDiffuse, vUv).g;
            col.b = texture2D(tDiffuse, vUv - off).b;
            col *= 1.0 - uAmount * 0.55 * smoothstep(0.12, 0.78, r2);
            float n = fract(sin(dot(vUv * vec2(1237.5, 6791.1) + fract(uTime), vec2(12.9898, 78.233))) * 43758.5453);
            col += (n - 0.5) * 0.028 * uAmount;
            gl_FragColor = vec4(max(col, 0.0), 1.0);
        }`,
};
