import * as THREE from "three";

/**
 * Pure Three.js Live Sculta-Pipe Draft Renderer (100% GPL-Clean — zero sculta-3d imports).
 *
 * Parses streaming `source.sculta` statements as Pi Agent writes them and incrementally
 * materializes each 3D part onto the viewport stage in real time with pop-in + holographic
 * wireframe pulse animations, until the final watertight compiled `.glb` takes over seamlessly.
 */

interface MacroDef {
  params: Array<{ name: string; defaultVal: string }>;
  body: string;
}

interface DraftPartRecord {
  signature: string;
  wrapper: THREE.Group;
  bornAtSec: number;
  wireMats: THREE.MeshBasicMaterial[];
}

type EvalValue =
  | { kind: "object"; obj: THREE.Group }
  | { kind: "curve"; curve: THREE.Curve<THREE.Vector3> };

function easeOutBack(x: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

/**
 * Strip `#` comments outside string literals and split into balanced top-level statements.
 * Incomplete trailing statements (mid-stream) are automatically skipped so half-typed code never flickers.
 */
function extractBalancedStatements(code: string): string[] {
  const lines = code.split(/\r?\n/);
  const cleanedLines: string[] = [];

  for (const rawLine of lines) {
    let out = "";
    let inStr: string | null = null;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (inStr) {
        out += ch;
        if (ch === inStr && rawLine[i - 1] !== "\\") inStr = null;
      } else if (ch === '"' || ch === "'") {
        inStr = ch;
        out += ch;
      } else if (ch === "#") {
        break;
      } else {
        out += ch;
      }
    }
    const trimmed = out.trim();
    if (trimmed) cleanedLines.push(trimmed);
  }

  const statements: string[] = [];
  let buf = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let inStr: string | null = null;

  for (const line of cleanedLines) {
    buf = buf ? `${buf} ${line}` : line;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inStr) {
        if (ch === inStr && line[i - 1] !== "\\") inStr = null;
      } else if (ch === '"' || ch === "'") {
        inStr = ch;
      } else if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth--;
      } else if (ch === "[") {
        bracketDepth++;
      } else if (ch === "]") {
        bracketDepth--;
      }
    }

    if (parenDepth === 0 && bracketDepth === 0 && !inStr) {
      statements.push(buf.trim());
      buf = "";
    } else if (parenDepth < 0 || bracketDepth < 0) {
      // Unbalanced syntax mid-stream: discard corrupted buffer safely
      buf = "";
      parenDepth = 0;
      bracketDepth = 0;
      inStr = null;
    }
  }

  return statements;
}

/**
 * Split a string by a delimiter character at top-level nesting (depth 0, outside quotes).
 */
function splitTopLevel(input: string, delim: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let p = 0;
  let b = 0;
  let inStr: string | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inStr) {
      if (ch === inStr && input[i - 1] !== "\\") inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "(") p++;
    else if (ch === ")") p--;
    else if (ch === "[") b++;
    else if (ch === "]") b--;
    else if (p === 0 && b === 0 && ch === delim) {
      // Handle `|>` pipe variant cleanly
      parts.push(input.slice(start, i).trim());
      if (delim === "|" && input[i + 1] === ">") i++;
      start = i + 1;
    }
  }
  const last = input.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

function unwrapOuterParens(expr: string): string {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let inStr: string | null = null;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (ch === inStr && s[i - 1] !== "\\") inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (wrapsAll) s = s.slice(1, -1).trim();
    else break;
  }
  return s;
}

/**
 * Safe recursive-descent arithmetic evaluator (supports +, -, *, /, unary -, parentheses, numbers).
 * Zero `eval()` or `Function()`.
 */
function evalNumber(expr: string, fallback = 0): number {
  const s = expr.trim();
  if (!s) return fallback;
  const direct = Number(s);
  if (Number.isFinite(direct)) return direct;

  let pos = 0;
  const skipWs = () => {
    while (pos < s.length && /\s/.test(s[pos])) pos++;
  };

  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (true) {
      skipWs();
      if (s[pos] === "+") {
        pos++;
        left += parseMulDiv();
      } else if (s[pos] === "-") {
        pos++;
        left -= parseMulDiv();
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): number => {
    let left = parseUnary();
    while (true) {
      skipWs();
      if (s[pos] === "*") {
        pos++;
        left *= parseUnary();
      } else if (s[pos] === "/") {
        pos++;
        const r = parseUnary();
        left = r !== 0 ? left / r : left;
      } else {
        break;
      }
    }
    return left;
  };

  const parseUnary = (): number => {
    skipWs();
    if (s[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (s[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    return parseAtom();
  };

  const parseAtom = (): number => {
    skipWs();
    if (s[pos] === "(") {
      pos++;
      const v = parseAddSub();
      skipWs();
      if (s[pos] === ")") pos++;
      return v;
    }
    const m = s.slice(pos).match(/^\d*\.?\d+(?:[eE][+-]?\d+)?/);
    if (m) {
      pos += m[0].length;
      return Number(m[0]);
    }
    return NaN;
  };

  const val = parseAddSub();
  return Number.isFinite(val) ? val : fallback;
}

interface ParsedCallArgs {
  positional: string[];
  named: Record<string, string>;
}

function parseCallArgs(rawArgs: string): ParsedCallArgs {
  const positional: string[] = [];
  const named: Record<string, string> = {};
  if (!rawArgs.trim()) return { positional, named };

  for (const item of splitTopLevel(rawArgs, ",")) {
    const eqIdx = findTopLevelChar(item, "=");
    if (eqIdx > 0) {
      const key = item.slice(0, eqIdx).trim();
      const val = item.slice(eqIdx + 1).trim();
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
        named[key] = val;
        continue;
      }
    }
    positional.push(item);
  }
  return { positional, named };
}

function findTopLevelChar(str: string, target: string): number {
  let p = 0;
  let b = 0;
  let inStr: string | null = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (ch === inStr && str[i - 1] !== "\\") inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "(") p++;
    else if (ch === ")") p--;
    else if (ch === "[") b++;
    else if (ch === "]") b--;
    else if (p === 0 && b === 0 && ch === target) return i;
  }
  return -1;
}

function parseTupleNumbers(raw: string): number[] {
  const trimmed = unwrapOuterParens(raw.trim());
  if (!trimmed) return [];
  return splitTopLevel(trimmed, ",").map((x) => evalNumber(x, 0));
}

function parseTupleList(raw: string): number[][] {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  return splitTopLevel(inner, ",").map((item) => parseTupleNumbers(item));
}

function parseCallExpr(expr: string): { name: string; rawArgs: string } | null {
  const s = expr.trim();
  const m = s.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([\s\S]*)\)$/);
  if (!m) return null;
  return { name: m[1], rawArgs: m[2] };
}

function createDraftMaterial(colorRgb?: [number, number, number], roughness = 0.72, metallic = 0.05): THREE.MeshPhysicalMaterial {
  const c = colorRgb
    ? new THREE.Color(
        Math.min(1, Math.max(0, colorRgb[0])),
        Math.min(1, Math.max(0, colorRgb[1])),
        Math.min(1, Math.max(0, colorRgb[2])),
      )
    : new THREE.Color(0xe6dfd3);
  const isGlossy = roughness < 0.25;
  return new THREE.MeshPhysicalMaterial({
    color: c,
    roughness: Math.min(1, Math.max(0.05, roughness)),
    metalness: Math.min(1, Math.max(0, metallic)),
    sheen: isGlossy ? 0.0 : 0.45,
    sheenRoughness: 0.75,
    clearcoat: isGlossy ? 0.95 : 0.0,
    clearcoatRoughness: isGlossy ? 0.08 : 0.5,
  });
}

function wrapInTransform(obj: THREE.Object3D): THREE.Group {
  const g = new THREE.Group();
  g.add(obj);
  return g;
}

function cloneGroupWithMaterials(src: THREE.Group): THREE.Group {
  const cloned = src.clone(true);
  cloned.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.material = Array.isArray(o.material)
        ? o.material.map((m) => m.clone())
        : o.material.clone();
    }
  });
  return cloned;
}

function disposeObjectTree(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      child.geometry?.dispose();
      if (Array.isArray(child.material)) {
        child.material.forEach((m) => m.dispose());
      } else {
        child.material?.dispose();
      }
    }
  });
}

export class LiveScultaDraftRenderer {
  /**
   * Outer root group placed in Three.js World Y-up space (`rotation = (0, 0, 0)`),
   * so rotating `this.root.rotation.y` spins cleanly like a horizontal turntable around World +Y!
   * All Sculta Z-up geometry lives inside `scultaSpace` (`rotation.x = -PI/2`), which maps
   * Sculta `(x, y, z)` -> Three.js `(x, z, -y)` without causing Euler-order barrel rolls.
   */
  public readonly root: THREE.Group;
  private readonly scultaSpace: THREE.Group;
  private readonly partsMap = new Map<string, DraftPartRecord>();
  private lastPartCount = 0;

  constructor() {
    this.root = new THREE.Group();
    this.root.name = "nuwa_live_sculta_draft";
    this.root.visible = false;

    this.scultaSpace = new THREE.Group();
    this.scultaSpace.name = "nuwa_live_sculta_zup_space";
    this.scultaSpace.rotation.x = -Math.PI / 2;
    this.root.add(this.scultaSpace);
  }

  get partCount(): number {
    return this.partsMap.size;
  }

  get active(): boolean {
    return this.root.visible && this.partsMap.size > 0;
  }

  clear(): void {
    for (const rec of this.partsMap.values()) {
      this.scultaSpace.remove(rec.wrapper);
      disposeObjectTree(rec.wrapper);
    }
    this.partsMap.clear();
    this.lastPartCount = 0;
    this.root.rotation.set(0, 0, 0);
    this.root.visible = false;
  }

  /**
   * Incrementally parse full streaming Sculta source and update only newly completed or changed parts.
   */
  updateFromCode(fullCode: string, nowSec: number): { partCount: number; newestPart: string | null } {
    const statements = extractBalancedStatements(fullCode);
    const macros = new Map<string, MacroDef>();
    const env = new Map<string, EvalValue>();
    const visibleExprs = new Map<string, string>();
    const orderedVisibleNames: string[] = [];

    for (const stmt of statements) {
      if (stmt.startsWith("units(")) continue;

      // 1. Macro definition: `def make_ear(s=1) = ...`
      const defMatch = stmt.match(/^def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]*)\)\s*=\s*([\s\S]+)$/);
      if (defMatch) {
        const [, fnName, rawParams, body] = defMatch;
        const params = rawParams.trim()
          ? splitTopLevel(rawParams, ",").map((p) => {
              const eq = p.indexOf("=");
              return eq >= 0
                ? { name: p.slice(0, eq).trim(), defaultVal: p.slice(eq + 1).trim() }
                : { name: p.trim(), defaultVal: "0" };
            })
          : [];
        macros.set(fnName, { params, body: body.trim() });
        continue;
      }

      // 2. Variable / Part assignment: `name = expr`
      const eqIdx = findTopLevelChar(stmt, "=");
      if (eqIdx <= 0) continue;
      const lhs = stmt.slice(0, eqIdx).trim();
      const rhs = stmt.slice(eqIdx + 1).trim();
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(lhs) || !rhs) continue;

      try {
        const val = this.evaluateExpr(rhs, env, macros, 0);
        if (val) {
          env.set(lhs, val);
          if (!lhs.startsWith("_") && val.kind === "object") {
            if (!visibleExprs.has(lhs)) orderedVisibleNames.push(lhs);
            visibleExprs.set(lhs, rhs);
          }
        }
      } catch {
        // Ignore single malformed/partial expression safely
      }
    }

    // Remove parts that disappeared (e.g. during script rewrite)
    for (const [name, rec] of this.partsMap.entries()) {
      if (!visibleExprs.has(name)) {
        this.scultaSpace.remove(rec.wrapper);
        disposeObjectTree(rec.wrapper);
        this.partsMap.delete(name);
      }
    }

    let newestPart: string | null = null;

    for (const name of orderedVisibleNames) {
      const sig = visibleExprs.get(name)!;
      const existing = this.partsMap.get(name);
      if (existing && existing.signature === sig) continue;

      const evaluated = env.get(name);
      if (!evaluated || evaluated.kind !== "object") continue;

      if (existing) {
        this.scultaSpace.remove(existing.wrapper);
        disposeObjectTree(existing.wrapper);
      }

      const partObj = cloneGroupWithMaterials(evaluated.obj);
      const wireMats: THREE.MeshBasicMaterial[] = [];

      // Add a glowing holographic wireframe shell that pulses when newly drawn and fades smoothly
      const meshesToOverlay: THREE.Mesh[] = [];
      partObj.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          meshesToOverlay.push(child);
        }
      });

      for (const m of meshesToOverlay) {
        const wMat = new THREE.MeshBasicMaterial({
          color: 0xf2cc8f,
          wireframe: true,
          transparent: true,
          opacity: 0.72,
          depthWrite: false,
        });
        const wireMesh = new THREE.Mesh(m.geometry, wMat);
        wireMesh.scale.setScalar(1.015);
        wireMesh.userData.__isDraftOverlay = true;
        m.add(wireMesh);
        wireMats.push(wMat);
      }

      const wrapper = new THREE.Group();
      wrapper.name = `draft_${name}`;
      wrapper.add(partObj);
      wrapper.scale.set(0.001, 0.001, 0.001);
      this.scultaSpace.add(wrapper);

      this.partsMap.set(name, {
        signature: sig,
        wrapper,
        bornAtSec: nowSec,
        wireMats,
      });
      newestPart = name;
    }

    this.root.visible = this.partsMap.size > 0;
    this.lastPartCount = this.partsMap.size;
    return { partCount: this.lastPartCount, newestPart };
  }

  /**
   * Animate newly sculpted parts popping in (`easeOutBack`) + holographic wireframe pulse fade-out.
   */
  tick(nowSec: number): void {
    if (!this.root.visible) return;
    for (const rec of this.partsMap.values()) {
      const age = Math.max(0, nowSec - rec.bornAtSec);
      const popT = Math.min(1, age / 0.45);
      const scaleVal = popT >= 1 ? 1 : Math.max(0.001, easeOutBack(popT));
      rec.wrapper.scale.setScalar(scaleVal);

      // Holographic scanline wireframe fades gently from 0.72 -> 0.0 over 1.2s
      const wireOpacity = age < 1.25 ? Math.max(0, 0.72 * (1 - age / 1.25)) : 0;
      for (const wm of rec.wireMats) {
        wm.opacity = wireOpacity;
        wm.visible = wireOpacity > 0.01;
      }
    }
  }

  private evaluateExpr(
    rawExpr: string,
    env: Map<string, EvalValue>,
    macros: Map<string, MacroDef>,
    depth: number,
  ): EvalValue | null {
    if (depth > 8) return null;
    const expr = unwrapOuterParens(rawExpr);
    if (!expr) return null;

    const stages = splitTopLevel(expr, "|");
    if (stages.length === 0) return null;

    let current = this.evaluateStageBase(stages[0], env, macros, depth + 1);
    if (!current) return null;

    for (let i = 1; i < stages.length; i++) {
      if (current.kind !== "object") break;
      current = {
        kind: "object",
        obj: this.applyPipeOp(current.obj, stages[i], env, macros, depth + 1),
      };
    }

    return current;
  }

  private evaluateStageBase(
    rawStage: string,
    env: Map<string, EvalValue>,
    macros: Map<string, MacroDef>,
    depth: number,
  ): EvalValue | null {
    const stage = unwrapOuterParens(rawStage);
    if (!stage) return null;

    // Reference to existing variable / helper
    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(stage)) {
      const found = env.get(stage);
      if (!found) return null;
      return found.kind === "object"
        ? { kind: "object", obj: cloneGroupWithMaterials(found.obj) }
        : found;
    }

    const call = parseCallExpr(stage);
    if (!call) {
      // Nested parenthesized pipe expression
      if (stage.includes("|")) return this.evaluateExpr(stage, env, macros, depth + 1);
      return null;
    }

    const { name, rawArgs } = call;
    const args = parseCallArgs(rawArgs);

    // User-defined macro call: e.g., `make_ear(-1)`
    const macro = macros.get(name);
    if (macro) {
      let expanded = macro.body;
      macro.params.forEach((p, idx) => {
        const argVal = args.named[p.name] ?? args.positional[idx] ?? p.defaultVal;
        const re = new RegExp(`\\b${p.name}\\b`, "g");
        expanded = expanded.replace(re, `(${argVal})`);
      });
      return this.evaluateExpr(expanded, env, macros, depth + 1);
    }

    // Curve constructors
    if (name === "bezier" || name === "nurbs" || name === "bspline" || name === "polyline") {
      const ptsRaw = args.positional[0] || args.named.pts || args.named.points || "";
      const tuples = parseTupleList(ptsRaw);
      const vecs = tuples
        .filter((t) => t.length >= 2)
        .map((t) => new THREE.Vector3(t[0] || 0, t[1] || 0, t[2] || 0));
      if (vecs.length < 2) return null;
      let curve: THREE.Curve<THREE.Vector3>;
      if (vecs.length === 2) {
        curve = new THREE.LineCurve3(vecs[0], vecs[1]);
      } else if (vecs.length === 3) {
        curve = new THREE.QuadraticBezierCurve3(vecs[0], vecs[1], vecs[2]);
      } else if (vecs.length === 4) {
        curve = new THREE.CubicBezierCurve3(vecs[0], vecs[1], vecs[2], vecs[3]);
      } else {
        curve = new THREE.CatmullRomCurve3(vecs);
      }
      return { kind: "curve", curve };
    }

    // Geometry primitives (all constructed in Sculta Z-up)
    const defaultMat = createDraftMaterial();

    if (name === "sphere" || name === "icosphere") {
      const r = Math.max(0.002, evalNumber(args.named.r ?? args.positional[0] ?? "0.1", 0.1));
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(r, 22, 16), defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "ellipsoid") {
      const rx = Math.max(0.002, evalNumber(args.named.rx ?? args.positional[0] ?? "0.1", 0.1));
      const ry = Math.max(0.002, evalNumber(args.named.ry ?? args.positional[1] ?? String(rx), rx));
      const rz = Math.max(0.002, evalNumber(args.named.rz ?? args.positional[2] ?? String(rx), rx));
      const geom = new THREE.SphereGeometry(1, 22, 16);
      geom.scale(rx, ry, rz);
      const mesh = new THREE.Mesh(geom, defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "box" || name === "cube") {
      const w = Math.max(0.002, evalNumber(args.named.w ?? args.named.x ?? args.positional[0] ?? "0.1", 0.1));
      const d = Math.max(0.002, evalNumber(args.named.d ?? args.named.y ?? args.positional[1] ?? String(w), w));
      const h = Math.max(0.002, evalNumber(args.named.h ?? args.named.z ?? args.positional[2] ?? String(w), w));
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, d, h), defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "cyl" || name === "cylinder") {
      const r = Math.max(0.002, evalNumber(args.named.r ?? args.positional[0] ?? "0.08", 0.08));
      const h = Math.max(0.002, evalNumber(args.named.h ?? args.positional[1] ?? "0.2", 0.2));
      const geom = new THREE.CylinderGeometry(r, r, h, 24);
      geom.rotateX(Math.PI / 2); // Align Three.js Y-axis cylinder to Sculta +Z axis
      const mesh = new THREE.Mesh(geom, defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "cone") {
      const r1 = Math.max(0.001, evalNumber(args.named.r1 ?? args.positional[0] ?? "0.06", 0.06));
      const r2 = Math.max(0.001, evalNumber(args.named.r2 ?? args.positional[1] ?? "0.01", 0.01));
      const h = Math.max(0.002, evalNumber(args.named.h ?? args.positional[2] ?? "0.15", 0.15));
      // Three.js CylinderGeometry(radiusTop, radiusBottom, height) -> after rotateX(+PI/2), +Y top becomes +Z top
      const geom = new THREE.CylinderGeometry(r2, r1, h, 24);
      geom.rotateX(Math.PI / 2);
      const mesh = new THREE.Mesh(geom, defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "capsule") {
      const r = Math.max(0.002, evalNumber(args.named.r ?? args.positional[0] ?? "0.05", 0.05));
      const h = Math.max(0.002, evalNumber(args.named.h ?? args.positional[1] ?? "0.16", 0.16));
      const geom = new THREE.CapsuleGeometry(r, h, 8, 16);
      geom.rotateX(Math.PI / 2);
      const mesh = new THREE.Mesh(geom, defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "torus") {
      const major = Math.max(0.004, evalNumber(args.named.R ?? args.positional[0] ?? "0.1", 0.1));
      const minor = Math.max(0.002, evalNumber(args.named.r ?? args.positional[1] ?? "0.03", 0.03));
      const mesh = new THREE.Mesh(new THREE.TorusGeometry(major, minor, 14, 28), defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "revolve") {
      const ptsRaw = args.positional[0] || "";
      const tuples = parseTupleList(ptsRaw);
      const lathePts = tuples
        .filter((t) => t.length >= 2)
        .map((t) => new THREE.Vector2(Math.max(0, t[0]), t[1]));
      if (lathePts.length < 2) return null;
      const geom = new THREE.LatheGeometry(lathePts, 28);
      geom.rotateX(Math.PI / 2); // Lathe Y -> Sculta +Z
      const mesh = new THREE.Mesh(geom, defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "extrude2d") {
      const outerTuples = parseTupleList(args.positional[0] || "");
      if (outerTuples.length < 3) return null;
      const z0 = evalNumber(args.positional[1] ?? "0", 0);
      const z1 = evalNumber(args.positional[2] ?? "0.05", 0.05);
      const plane = (args.named.plane || "xy").replace(/['"]/g, "").toLowerCase();
      const shape = new THREE.Shape();
      shape.moveTo(outerTuples[0][0] || 0, outerTuples[0][1] || 0);
      for (let i = 1; i < outerTuples.length; i++) {
        shape.lineTo(outerTuples[i][0] || 0, outerTuples[i][1] || 0);
      }
      shape.closePath();
      const depth = Math.max(0.002, Math.abs(z1 - z0));
      const geom = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false });
      geom.translate(0, 0, Math.min(z0, z1));
      if (plane === "xz") {
        geom.rotateX(Math.PI / 2);
      } else if (plane === "yz") {
        geom.rotateY(Math.PI / 2);
        geom.rotateX(Math.PI / 2);
      }
      const mesh = new THREE.Mesh(geom, defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "hull") {
      const listRaw = (args.positional[0] || "").trim().replace(/^\[/, "").replace(/\]$/, "");
      const items = splitTopLevel(listRaw, ",");
      const g = new THREE.Group();
      for (const item of items) {
        const val = this.evaluateExpr(item, env, macros, depth + 1);
        if (val && val.kind === "object") g.add(val.obj);
      }
      return g.children.length > 0 ? { kind: "object", obj: g } : null;
    }

    if (name === "tube") {
      const curveExpr = args.positional[0] || args.named.path || "";
      const curveVal = this.evaluateExpr(curveExpr, env, macros, depth + 1);
      if (!curveVal || curveVal.kind !== "curve") return null;
      const r = Math.max(0.003, evalNumber(args.named.r ?? args.positional[1] ?? "0.04", 0.04));
      const g = new THREE.Group();
      const tubeMesh = new THREE.Mesh(new THREE.TubeGeometry(curveVal.curve, 20, r, 14, false), defaultMat);
      g.add(tubeMesh);
      // Rounded endcaps for organic silhouette
      const p0 = curveVal.curve.getPoint(0);
      const p1 = curveVal.curve.getPoint(1);
      const capGeo = new THREE.SphereGeometry(r, 14, 10);
      const cap0 = new THREE.Mesh(capGeo, defaultMat);
      cap0.position.copy(p0);
      const cap1 = new THREE.Mesh(capGeo.clone(), defaultMat);
      cap1.position.copy(p1);
      g.add(cap0, cap1);
      return { kind: "object", obj: g };
    }

    if (name === "sweep") {
      const profileTuples = parseTupleList(args.positional[0] || "");
      const curveExpr = args.positional[1] || "";
      const curveVal = this.evaluateExpr(curveExpr, env, macros, depth + 1);
      if (!curveVal || curveVal.kind !== "curve") return null;
      let maxR = 0.035;
      if (profileTuples.length > 0) {
        const rs = profileTuples.map((t) => Math.hypot(t[0] || 0, t[1] || 0));
        maxR = Math.max(0.008, Math.min(0.18, Math.max(...rs)));
      }
      const scaleEnd = Math.max(0.08, evalNumber(args.named.scale_end ?? "0.45", 0.45));
      const tubularSegs = 18;
      const radialSegs = 12;
      const geom = new THREE.TubeGeometry(curveVal.curve, tubularSegs, maxR, radialSegs, false);
      // Taper cross-section smoothly along the curve from 1.0 -> scaleEnd
      const posAttr = geom.attributes.position;
      const centers: THREE.Vector3[] = [];
      for (let i = 0; i <= tubularSegs; i++) {
        centers.push(curveVal.curve.getPointAt(i / tubularSegs));
      }
      const tmp = new THREE.Vector3();
      for (let i = 0; i <= tubularSegs; i++) {
        const t = i / tubularSegs;
        const factor = 1 + (scaleEnd - 1) * t;
        const center = centers[i];
        for (let j = 0; j <= radialSegs; j++) {
          const idx = i * (radialSegs + 1) + j;
          tmp.fromBufferAttribute(posAttr, idx).sub(center).multiplyScalar(factor).add(center);
          posAttr.setXYZ(idx, tmp.x, tmp.y, tmp.z);
        }
      }
      geom.computeVertexNormals();
      const mesh = new THREE.Mesh(geom, defaultMat);
      return { kind: "object", obj: wrapInTransform(mesh) };
    }

    if (name === "inst") {
      const protoExpr = args.positional[0] || "";
      const protoVal = this.evaluateExpr(protoExpr, env, macros, depth + 1);
      if (!protoVal || protoVal.kind !== "object") return null;

      const atList = args.named.at ? parseTupleList(args.named.at) : [[0, 0, 0]];
      const rotList = args.named.rot ? parseTupleList(args.named.rot) : [];
      const scaleList = args.named.scale ? parseTupleList(args.named.scale) : [];

      const g = new THREE.Group();
      atList.forEach((pos, idx) => {
        const instObj = cloneGroupWithMaterials(protoVal.obj);
        const holder = new THREE.Group();
        holder.add(instObj);
        const r = rotList[idx];
        if (r && r.length >= 3) {
          holder.rotation.set(
            THREE.MathUtils.degToRad(r[0]),
            THREE.MathUtils.degToRad(r[1]),
            THREE.MathUtils.degToRad(r[2]),
          );
        }
        const sc = scaleList[idx];
        if (sc && sc.length >= 1) {
          holder.scale.set(sc[0] || 1, sc[1] ?? sc[0] ?? 1, sc[2] ?? sc[0] ?? 1);
        }
        holder.position.set(pos[0] || 0, pos[1] || 0, pos[2] || 0);
        g.add(holder);
      });
      return { kind: "object", obj: g };
    }

    return null;
  }

  private applyPipeOp(
    target: THREE.Group,
    rawOp: string,
    env: Map<string, EvalValue>,
    macros: Map<string, MacroDef>,
    depth: number,
  ): THREE.Group {
    const call = parseCallExpr(rawOp);
    if (!call) return target;
    const { name, rawArgs } = call;
    const args = parseCallArgs(rawArgs);

    if (name === "scale") {
      const sx = evalNumber(args.named.x ?? args.positional[0] ?? "1", 1);
      const sy = evalNumber(args.named.y ?? args.positional[1] ?? String(args.positional.length === 1 && !args.named.x ? sx : 1), 1);
      const sz = evalNumber(args.named.z ?? args.positional[2] ?? String(args.positional.length === 1 && !args.named.x ? sx : 1), 1);
      const wrapped = wrapInTransform(target);
      wrapped.scale.set(sx || 1, sy || 1, sz || 1);
      return wrapped;
    }

    if (name === "move" || name === "translate") {
      const dx = evalNumber(args.named.x ?? args.positional[0] ?? "0", 0);
      const dy = evalNumber(args.named.y ?? args.positional[1] ?? "0", 0);
      const dz = evalNumber(args.named.z ?? args.positional[2] ?? "0", 0);
      const wrapped = wrapInTransform(target);
      wrapped.position.set(dx, dy, dz);
      return wrapped;
    }

    if (name === "rot" || name === "rotate") {
      const rx = evalNumber(args.named.x ?? args.positional[0] ?? "0", 0);
      const ry = evalNumber(args.named.y ?? args.positional[1] ?? "0", 0);
      const rz = evalNumber(args.named.z ?? args.positional[2] ?? "0", 0);
      const wrapped = wrapInTransform(target);
      wrapped.rotation.set(
        THREE.MathUtils.degToRad(rx),
        THREE.MathUtils.degToRad(ry),
        THREE.MathUtils.degToRad(rz),
      );
      return wrapped;
    }

    if (name === "align_z0") {
      const z0 = evalNumber(args.positional[0] ?? "0", 0);
      target.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(target);
      if (!box.isEmpty()) {
        const wrapped = wrapInTransform(target);
        wrapped.position.z = z0 - box.min.z;
        return wrapped;
      }
      return target;
    }

    if (name === "mirror") {
      const axis = (args.positional[0] || "x").replace(/['"]/g, "").toLowerCase();
      const copy = cloneGroupWithMaterials(target);
      const container = new THREE.Group();
      container.add(target);
      const mirrorWrap = wrapInTransform(copy);
      if (axis === "y") mirrorWrap.scale.y = -1;
      else if (axis === "z") mirrorWrap.scale.z = -1;
      else mirrorWrap.scale.x = -1;
      container.add(mirrorWrap);
      return container;
    }

    if (name === "add" || name === "union" || name === "smooth_add" || name === "sadd" || name === "merge") {
      const otherExpr = args.positional[0] || "";
      const otherVal = this.evaluateExpr(otherExpr, env, macros, depth + 1);
      if (otherVal && otherVal.kind === "object") {
        const container = new THREE.Group();
        container.add(target);
        container.add(otherVal.obj);
        return container;
      }
      return target;
    }

    if (name === "vcolor" || name === "bake_color") {
      const low = args.named.low ? parseTupleNumbers(args.named.low) : [];
      const high = args.named.high ? parseTupleNumbers(args.named.high) : [];
      const col = args.named.color ? parseTupleNumbers(args.named.color) : [];
      let rgb: [number, number, number] | undefined;
      if (low.length >= 3 && high.length >= 3) {
        rgb = [(low[0] + high[0]) * 0.5, (low[1] + high[1]) * 0.5, (low[2] + high[2]) * 0.5];
      } else if (col.length >= 3) {
        rgb = [col[0], col[1], col[2]];
      }
      if (rgb) {
        const mat = createDraftMaterial(rgb, 0.82, 0.04);
        target.traverse((o) => {
          if (o instanceof THREE.Mesh && !o.userData.__isDraftOverlay) {
            o.material = mat.clone();
            o.userData.__hasDraftVColor = true;
          }
        });
      }
      return target;
    }

    if (name === "mat" || name === "material") {
      let rgb: [number, number, number] | undefined;
      if (args.named.color) {
        const nums = parseTupleNumbers(args.named.color);
        if (nums.length >= 3) rgb = [nums[0], nums[1], nums[2]];
      }
      const roughness = args.named.roughness ? evalNumber(args.named.roughness, 0.72) : 0.72;
      const metallic = args.named.metallic ? evalNumber(args.named.metallic, 0.05) : 0.05;
      const isWhiteMultiplier = Boolean(rgb && rgb[0] >= 0.98 && rgb[1] >= 0.98 && rgb[2] >= 0.98);
      const mat = createDraftMaterial(rgb, roughness, metallic);
      target.traverse((o) => {
        if (o instanceof THREE.Mesh && !o.userData.__isDraftOverlay) {
          // Preserve vcolor preview tint when mat uses white multiplier color=(1,1,1)
          if (isWhiteMultiplier && o.userData.__hasDraftVColor) return;
          o.material = mat.clone();
        }
      });
      return target;
    }

    // Safely pass through Sculta-only operators (`smooth`, `bevel`, `group`, `cut`, `remesh`, `uv`)
    return target;
  }
}
