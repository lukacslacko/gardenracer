// Startup GPU warm-up helpers (used by Game.prewarmGpu). Owner: integrator.
//
// WebGL drivers do a lot of work lazily, on the first draw that needs it: shader programs (three.js keys them on
// the scene's light counts, so every lamp / headlight toggle needs a different set), the pipeline state of each
// program for each target format (ANGLE / Metal: the 4x MSAA HDR scene target, the puddle's reflection target and
// the depth-only shadow maps all differ), texture uploads, and the shadow-depth programs (built only inside a shadow
// pass). Anything left for later stalls a frame for 50-350 ms. The warm-up therefore draws EVERY renderable once,
// in every light state, into every kind of target, before the game starts; SceneExposure makes "every renderable"
// literal for the duration of those draws.
import * as THREE from 'three';

/**
 * Temporarily makes everything in a scene drawable from any camera: frustum culling off, hidden objects shown (not
 * lights: their visibility is the light state being warmed), and empty instanced draws given one instance (three.js
 * skips zero-instance draws, so the particle pools would otherwise first be drawn when the first dirt flies).
 * restore() puts every touched property back exactly.
 */
export class SceneExposure {
  private readonly culled: THREE.Object3D[] = [];
  private readonly hidden: THREE.Object3D[] = [];
  private readonly emptyMeshes: THREE.InstancedMesh[] = [];
  private readonly emptyGeos: THREE.InstancedBufferGeometry[] = [];

  expose(scene: THREE.Object3D): void {
    scene.traverse((o) => {
      if (o.frustumCulled) {
        o.frustumCulled = false;
        this.culled.push(o);
      }
      if (!o.visible && !(o as THREE.Light).isLight) {
        o.visible = true;
        this.hidden.push(o);
      }
      const im = o as THREE.InstancedMesh;
      if (im.isInstancedMesh && im.count === 0 && im.instanceMatrix.count > 0 && im.boundingSphere === null) {
        // (only while no bounding sphere is cached: one computed from the stand-in instance would stick)
        im.count = 1;
        this.emptyMeshes.push(im);
      }
      const geo = (o as THREE.Mesh).geometry as THREE.InstancedBufferGeometry | undefined;
      if (geo && geo.isInstancedBufferGeometry && geo.instanceCount === 0 && !this.emptyGeos.includes(geo)) {
        geo.instanceCount = 1;
        this.emptyGeos.push(geo);
      }
    });
  }

  restore(): void {
    for (const o of this.culled) o.frustumCulled = true;
    for (const o of this.hidden) o.visible = false;
    for (const m of this.emptyMeshes) {
      m.count = 0;
      m.boundingSphere = null;
      m.boundingBox = null;
    }
    for (const g of this.emptyGeos) g.instanceCount = 0;
    this.culled.length = this.hidden.length = this.emptyMeshes.length = this.emptyGeos.length = 0;
  }
}

/** Ask every shadow-casting light in the scene (visible or not) for one redraw of its shadow map. */
export function requestAllShadows(scene: THREE.Object3D): void {
  scene.traverse((o) => {
    const l = o as THREE.Light & { shadow?: THREE.LightShadow };
    if (l.isLight && l.castShadow && l.shadow) l.shadow.needsUpdate = true;
  });
}

// ---- debug checks (?debug=1) ----------------------------------------------------------------------------------

type ProgramInfo = { name: string; cacheKey: string; program?: WebGLProgram };

let samplerTypes: Set<number> | null = null;

/** Number of sampler uniforms a linked program uses (texture units it binds). */
function samplerCount(gl: WebGL2RenderingContext, prog: WebGLProgram): number {
  if (!samplerTypes) {
    samplerTypes = new Set([
      gl.SAMPLER_2D, gl.SAMPLER_CUBE, gl.SAMPLER_3D, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY,
      gl.SAMPLER_2D_ARRAY_SHADOW, gl.SAMPLER_CUBE_SHADOW, gl.INT_SAMPLER_2D, gl.UNSIGNED_INT_SAMPLER_2D,
      gl.INT_SAMPLER_3D, gl.UNSIGNED_INT_SAMPLER_3D, gl.INT_SAMPLER_CUBE, gl.UNSIGNED_INT_SAMPLER_CUBE,
      gl.INT_SAMPLER_2D_ARRAY, gl.UNSIGNED_INT_SAMPLER_2D_ARRAY,
    ]);
  }
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const u = gl.getActiveUniform(prog, i);
    if (u && samplerTypes.has(u.type)) s += u.size;
  }
  return s;
}

/**
 * Debug watchdog for the light / program budget: remembers the programs that exist after the warm-up, logs any
 * program linked later (a frame that stalled on a compile) and warns about programs close to the fragment
 * texture-unit limit (16 on Apple GPUs: one more sampler and the program fails to link).
 */
export class ProgramWatch {
  private readonly seen = new Set<unknown>();
  private count = 0;
  private readonly gl: WebGL2RenderingContext;
  private readonly maxUnits: number;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    this.gl = renderer.getContext() as WebGL2RenderingContext;
    this.maxUnits = this.gl.getParameter(this.gl.MAX_TEXTURE_IMAGE_UNITS) as number;
    const progs = (renderer.info.programs ?? []) as unknown as ProgramInfo[];
    let worst = 0;
    let worstName = '';
    for (const p of progs) {
      this.seen.add(p);
      const s = this.samplers(p);
      if (s > worst) {
        worst = s;
        worstName = p.name;
      }
    }
    this.count = progs.length;
    console.log(`[game] ${progs.length} programs after warm-up; most samplers: ${worst}/${this.maxUnits} (${worstName || '?'})`);
  }

  private samplers(p: ProgramInfo): number {
    if (!p.program) return 0;
    const s = samplerCount(this.gl, p.program);
    if (s > this.maxUnits - 2) console.warn(`[game] program "${p.name}" uses ${s} of ${this.maxUnits} texture units`);
    return s;
  }

  /** Call once per frame: cheap unless the program list changed. */
  check(): void {
    const progs = (this.renderer.info.programs ?? []) as unknown as ProgramInfo[];
    if (progs.length === this.count) return;
    this.count = progs.length;
    for (const p of progs) {
      if (this.seen.has(p)) continue;
      this.seen.add(p);
      console.warn(`[game] program compiled after the warm-up: "${p.name || '(unnamed)'}" (${this.samplers(p)} samplers)`);
    }
  }
}
