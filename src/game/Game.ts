// Orchestrates all modules: construction order, fixed-tick simulation, per-frame update order, actions,
// URL/test hooks. Owner: integrator. Module owners should not need to change this file; if they must, keep the
// change minimal and mention it in their report.
import * as THREE from 'three';
import { QUALITY_PRESETS, TICK_DT, type QualityLevel, type QualitySettings } from '../core/config';
import { bus } from '../core/events';
import { parseParams, type GameParams } from '../core/params';
import { makeControlInput, type TrackDef, type VehicleState } from '../core/types';
import { AudioEngine } from '../audio/AudioEngine';
import { Particles } from '../fx/Particles';
import { Grass } from '../ground/Grass';
import { GroundSim } from '../ground/GroundSim';
import { GroundTextures } from '../ground/GroundTextures';
import { TerrainRenderer } from '../ground/TerrainRenderer';
import { GroundPersistence } from '../persist/Persistence';
import { Lighting } from '../render/Lighting';
import { RenderPipeline } from '../render/RenderPipeline';
import { GateMarkers } from '../track/GateMarkers';
import { LapTimer } from '../track/LapTimer';
import { TrackEditor } from '../track/TrackEditor';
import { TrackStore } from '../track/TrackStore';
import { startPose } from '../track/trackGeom';
import { Hud } from '../ui/Hud';
import { CarModel } from '../vehicle/CarModel';
import { VehiclePhysics } from '../vehicle/VehiclePhysics';
import { DEFAULT_SPEC } from '../vehicle/VehicleSpec';
import { Garden } from '../world/Garden';
import { SPAWN } from '../world/layout';
import { Autopilot } from './Autopilot';
import { CameraRig } from './CameraRig';
import { Input, type GameAction } from './Input';

const QUALITY_KEY = 'gardenracer.quality';

export class Game {
  ready = false;
  readonly params: GameParams;
  readonly quality: QualitySettings;

  pipeline!: RenderPipeline;
  lighting!: Lighting;
  ground!: GroundSim;
  groundTex!: GroundTextures;
  terrain!: TerrainRenderer;
  grass!: Grass;
  garden!: Garden;
  physics!: VehiclePhysics;
  car!: CarModel;
  ghost!: CarModel;
  particles!: Particles;
  cameraRig!: CameraRig;
  input!: Input;
  hud!: Hud;
  audio!: AudioEngine;
  trackStore!: TrackStore;
  lapTimer!: LapTimer;
  editor!: TrackEditor;
  gateMarkers!: GateMarkers;
  persistence!: GroundPersistence;
  readonly autopilot = new Autopilot();

  paused = false;
  /** simulation time (s) */
  time = 0;
  /** render-interpolated vehicle state (pose lerped between ticks; wheels shared with physics.state) */
  renderState!: VehicleState;

  private acc = 0;
  private lampsVisible = true;
  private carLightsVisible = true;
  private prewarmed = false;
  private lastFrame = 0;
  private fps = 60;
  private frameMs = 16;
  private readonly apControl = makeControlInput();
  private container!: HTMLElement;

  constructor(params: GameParams = parseParams(location.search)) {
    this.params = params;
    let level: QualityLevel = params.quality ?? 'high';
    if (!params.quality) {
      try {
        const saved = localStorage.getItem(QUALITY_KEY) as QualityLevel | null;
        if (saved && saved in QUALITY_PRESETS) level = saved;
      } catch {
        /* ignore */
      }
    }
    this.quality = { ...QUALITY_PRESETS[level] };
  }

  async init(container: HTMLElement): Promise<void> {
    this.container = container;
    const q = this.quality;
    const t0 = performance.now();

    this.pipeline = new RenderPipeline(container, q);
    const scene = this.pipeline.scene;
    const renderer = this.pipeline.renderer;
    this.lighting = new Lighting(scene, renderer, q);

    this.ground = new GroundSim();
    this.persistence = new GroundPersistence(this.ground);
    if (!this.params.fresh) {
      try {
        await this.persistence.load();
      } catch (e) {
        console.warn('[game] could not load saved garden', e);
      }
    }
    this.groundTex = new GroundTextures(this.ground, renderer);
    this.terrain = new TerrainRenderer(scene, this.ground, this.groundTex, q);
    this.grass = new Grass(scene, this.ground, this.groundTex, q);
    this.garden = new Garden(scene, this.ground, q, renderer);
    this.garden.setGroundUniforms(this.groundTex.uniforms);
    this.ground.waterDepthProvider = (x, z) => this.garden.waterDepthAt(x, z);

    this.physics = new VehiclePhysics(this.ground, DEFAULT_SPEC);
    this.car = new CarModel(DEFAULT_SPEC, { quality: q });
    scene.add(this.car.root);
    this.ghost = new CarModel(DEFAULT_SPEC, { ghost: true, quality: q });
    this.ghost.root.visible = false;
    scene.add(this.ghost.root);

    this.particles = new Particles(scene, this.ground, q);
    this.ground.onEjecta = (e) => this.particles.spawn(e);

    this.cameraRig = new CameraRig(renderer.domElement, this.ground);
    this.input = new Input(window);
    this.input.onAction = (a) => this.action(a);
    this.hud = new Hud(container);
    this.hud.onAction = (a) => this.action(a);
    this.hud.onQuality = (level) => this.setQuality(level);
    this.hud.qualityLevel = q.level;
    this.input.vehicle = this.physics.state;
    this.audio = new AudioEngine();
    if (this.params.test) this.audio.setMuted(true);

    this.trackStore = new TrackStore();
    this.lapTimer = new LapTimer();
    this.hud.link({ camera: this.cameraRig.camera, lapTimer: this.lapTimer, vehicle: this.physics.state, ghost: this.ghost.root });
    this.gateMarkers = new GateMarkers(scene, this.ground);
    this.editor = new TrackEditor(container, this.ground, this.trackStore);
    this.editor.onTrackChanged = (t) => {
      const switched = (t?.id ?? null) !== (this.lapTimer.track?.id ?? null);
      this.setTrack(t);
      // a newly chosen track: put the car on its start line
      if (switched && t) {
        const sp = startPose(t);
        if (sp) this.physics.reset(sp.x, sp.z, sp.yaw);
      }
    };
    this.editor.onOpenChange = (open) => {
      this.input.enabled = !open;
    };
    const activeId = this.trackStore.activeId;
    this.setTrack(activeId ? this.trackStore.get(activeId) : null);

    const s = this.physics.state;
    this.renderState = {
      ...s,
      position: s.position.clone(),
      quaternion: s.quaternion.clone(),
    };

    // spawn
    const sp = this.params.spawn;
    this.physics.reset(sp ? sp[0] : SPAWN.x, sp ? sp[1] : SPAWN.z, sp ? sp[2] : SPAWN.yaw);
    this.syncRenderState(1);

    // initial look
    this.lighting.setTimeOfDay(this.parseTime(this.params.time ?? 'day'), true);
    this.car.setHeadlights(this.lighting.night > 0.5);
    bus.on('nightChanged', ({ night }) => {
      if (night > 0.6 && !this.car.headlightsOn) this.car.setHeadlights(true);
      if (night < 0.2 && this.car.headlightsOn) this.car.setHeadlights(false);
    });
    if (this.params.cam) this.cameraRig.setMode(this.params.cam);
    if (this.params.view !== null) this.cameraRig.view = this.params.view;
    this.autopilot.targetSpeed = this.params.apSpeed;
    this.autopilot.steerLimit = (v) => this.physics.steerLimit(v);
    if (this.params.autopilot) this.autopilot.setMode(this.params.autopilot, this.lapTimer.track);
    this.hud.setVisible(this.params.hud);
    this.paused = this.params.pause;

    window.addEventListener('resize', () => this.resize());
    this.resize();
    const unlock = () => this.audio.unlock();
    window.addEventListener('keydown', unlock);
    window.addEventListener('pointerdown', unlock);

    if (this.params.warp > 0) this.simulate(this.params.warp);
    if (this.params.editor) this.editor.open();
    if (!this.params.nosave) this.persistence.startAutoSave(20);

    // settle camera
    for (let i = 0; i < 30; i++) this.cameraRig.update(1 / 30, this.renderState, this.car);

    console.log(`[game] init ${(performance.now() - t0).toFixed(0)} ms, quality=${q.level}`);
    this.lastFrame = performance.now();
    renderer.setAnimationLoop((t) => this.frame(t));
    this.ready = true;
  }

  // ---- simulation ------------------------------------------------------------------------------

  private tick(): void {
    const auto = this.autopilot.mode !== 'off';
    if (auto && !this.params.test) {
      // any driver input takes over from the autopilot
      const c = this.input.control;
      if (Math.abs(c.throttle) > 0.1 || Math.abs(c.steer) > 0.3) this.autopilot.setMode('off');
    }
    const ctl = this.autopilot.mode !== 'off' ? this.autopilot.drive(this.physics.state, this.apControl, TICK_DT) : this.input.control;
    this.physics.step(TICK_DT, ctl);
    this.ground.tick(TICK_DT);
    this.lapTimer.tick(TICK_DT, this.physics.prevPosition, this.physics.state.position, this.physics.state.quaternion);
    this.time += TICK_DT;
  }

  /** Run `seconds` of simulation instantly (used by ?warp= and tests). */
  simulate(seconds: number): void {
    const n = Math.round(seconds / TICK_DT);
    const cam = this.cameraRig.camera;
    for (let i = 0; i < n; i++) {
      this.tick();
      if (i % 4 === 3) this.particles.update(TICK_DT * 4, cam, this.lighting.night);
    }
    for (let i = 0; i < 120; i++) this.particles.update(1 / 60, cam, this.lighting.night);
    this.syncRenderState(1);
  }

  private syncRenderState(alpha: number): void {
    const s = this.physics.state;
    const r = this.renderState;
    const pos = r.position;
    const quat = r.quaternion;
    Object.assign(r, s);
    r.position = pos;
    r.quaternion = quat;
    r.position.lerpVectors(this.physics.prevPosition, s.position, alpha);
    r.quaternion.slerpQuaternions(this.physics.prevQuaternion, s.quaternion, alpha);
  }

  private frame(now: number): void {
    const raw = (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    const dt = Math.min(Math.max(raw, 0), 0.1);
    if (raw > 0) {
      this.fps += (1 / Math.max(raw, 1e-3) - this.fps) * 0.05;
      this.frameMs += (raw * 1000 - this.frameMs) * 0.05;
    }
    const cam = this.cameraRig.camera;
    const night = this.lighting.night;

    this.input.poll(dt);
    if (!this.paused) {
      this.acc += dt;
      let n = 0;
      while (this.acc >= TICK_DT && n < 12) {
        this.tick();
        this.acc -= TICK_DT;
        n++;
      }
      if (n >= 12) this.acc = 0;
    }
    this.syncRenderState(this.paused ? 1 : this.acc / TICK_DT);
    const rs = this.renderState;
    const pdt = this.paused ? 0 : dt;

    this.particles.update(pdt, cam, night);
    this.groundTex.sync();
    this.car.update(pdt, rs, night);
    const gp = this.lapTimer.ghostPose(this.paused ? 1 : this.acc / TICK_DT);
    this.ghost.root.visible = !!gp;
    if (gp) {
      this.ghost.root.position.set(gp.x, gp.y, gp.z);
      this.ghost.root.quaternion.set(gp.qx, gp.qy, gp.qz, gp.qw);
    }
    this.cameraRig.update(dt, rs, this.car);
    this.terrain.update(cam);
    this.grass.update(pdt, cam, this.time, night, rs);
    this.garden.update(pdt, this.time, night, cam, rs);
    this.lighting.update(dt, rs.position, cam);
    this.gateMarkers.update(dt, this.lapTimer.state, night, this.time, rs);
    if (this.editor.isOpen) {
      _fwd.set(0, 0, -1).applyQuaternion(rs.quaternion);
      this.editor.setCar(rs.position.x, rs.position.z, Math.atan2(-_fwd.x, -_fwd.z));
      this.editor.update(dt);
    }
    this.audio.update(dt, this.physics.state, cam, this.paused);
    this.hud.update(dt, {
      speed: rs.forwardSpeed,
      cameraLabel: this.cameraRig.label,
      lap: this.lapTimer.track ? this.lapTimer.state : null,
      fps: this.fps,
      night,
      paused: this.paused,
      headlights: this.car.headlightsOn,
      muted: this.audio.muted,
    });
    this.applyLightVisibility(night);
    this.pipeline.render(cam, dt, night);
    if (!this.prewarmed) {
      this.prewarmed = true;
      void this.prewarmLightStates();
    }
  }

  // ---- light visibility ----------------------------------------------------------------------
  //
  // Every light costs shading time in every lit material even at intensity 0 (the grass alone pays several ms).
  // So lamp lights exist only at night and the car's lights only while they are on. Toggling `visible` changes the
  // renderer's light state, which would recompile every program; prewarmLightStates() compiles all four light
  // combinations right after startup (asynchronously), so later toggles just switch to cached programs.

  private applyLightVisibility(night: number): void {
    const lamps = night > 0.02;
    if (lamps !== this.lampsVisible) {
      for (const l of this.garden.lampLights) l.visible = lamps;
      this.lampsVisible = lamps;
    }
    const carOn = this.car.lightsActive;
    if (carOn !== this.carLightsVisible) {
      for (const l of this.car.lights) l.visible = carOn;
      this.carLightsVisible = carOn;
    }
  }

  private setLightState(lamps: boolean, carOn: boolean): void {
    for (const l of this.garden.lampLights) l.visible = lamps;
    for (const l of this.car.lights) l.visible = carOn;
  }

  /** Compile the programs for all lamp/car light combinations so day/night and headlight toggles never hitch. */
  private async prewarmLightStates(): Promise<void> {
    const r = this.pipeline.renderer;
    const scene = this.pipeline.scene;
    const cam = this.cameraRig.camera;
    const t0 = performance.now();
    const cur: [boolean, boolean] = [this.lampsVisible, this.carLightsVisible];
    const combos: Array<[boolean, boolean]> = [[false, false], [true, false], [false, true], [true, true]];
    for (const [a, b] of combos) {
      if (a === cur[0] && b === cur[1]) continue;
      this.setLightState(a, b);
      const p = r.compileAsync(scene, cam);
      this.setLightState(this.lampsVisible, this.carLightsVisible);
      try {
        await p;
      } catch (e) {
        console.warn('[game] prewarm failed', e);
      }
    }
    if (this.params.debug) console.log(`[game] light states prewarmed in ${(performance.now() - t0).toFixed(0)} ms`);
  }

  // ---- actions ---------------------------------------------------------------------------------

  action(a: GameAction): void {
    switch (a) {
      case 'camera':
        this.cameraRig.next();
        bus.emit('cameraMode', { mode: this.cameraRig.mode, label: this.cameraRig.label });
        break;
      case 'view':
        if (this.cameraRig.mode === 'standing') this.cameraRig.view++;
        else this.cameraRig.setMode('standing');
        bus.emit('cameraMode', { mode: this.cameraRig.mode, label: this.cameraRig.label });
        break;
      case 'reset':
        this.respawn();
        break;
      case 'dayNight':
        this.lighting.toggleDayNight();
        break;
      case 'map':
        this.editor.toggle();
        break;
      case 'headlights':
        this.car.setHeadlights(!this.car.headlightsOn);
        break;
      case 'pause':
        this.paused = !this.paused;
        break;
      case 'help':
        this.hud.toggleHelp();
        break;
      case 'mute':
        this.audio.setMuted(!this.audio.muted);
        break;
      case 'resetGarden':
        this.ground.reset();
        void this.persistence.clear();
        bus.emit('groundReset', {});
        bus.emit('notify', { text: 'Garden restored', kind: 'info' });
        break;
      case 'restartLap':
        this.lapTimer.restart();
        bus.emit('lap', { type: 'reset', gate: 0, time: 0 });
        break;
    }
  }

  /** Put the car back on its wheels where it is (or at spawn if outside the garden). */
  respawn(): void {
    const s = this.physics.state;
    _fwd.set(0, 0, -1).applyQuaternion(s.quaternion);
    const yaw = Math.atan2(-_fwd.x, -_fwd.z);
    this.physics.reset(s.position.x, s.position.z, Number.isFinite(yaw) ? yaw : SPAWN.yaw);
    this.lapTimer.restart();
  }

  setTrack(t: TrackDef | null): void {
    this.lapTimer.setTrack(t);
    this.gateMarkers.setTrack(t);
    this.trackStore.activeId = t?.id ?? null;
    if (this.autopilot.mode === 'track') this.autopilot.setMode('track', t);
    bus.emit('trackChanged', { id: t?.id ?? null });
  }

  setQuality(level: QualityLevel): void {
    try {
      localStorage.setItem(QUALITY_KEY, level);
    } catch {
      /* ignore */
    }
    location.reload();
  }

  private parseTime(t: string): number {
    if (t === 'day') return 13;
    if (t === 'morning') return 8.5;
    if (t === 'dusk') return 19.6;
    if (t === 'night') return 23;
    const h = parseFloat(t);
    return Number.isFinite(h) ? h : 13;
  }

  private resize(): void {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.pipeline.setSize(w, h);
    this.cameraRig.resize(w / h);
  }

  // ---- test hooks (window.__game) ----------------------------------------------------------------

  /** Apply URL-style params at runtime, e.g. "cam=cockpit&time=night&warp=10". */
  applyParams(str: string): void {
    const q = new URLSearchParams(str);
    const p = parseParams(str);
    if (p.cam) this.cameraRig.setMode(p.cam);
    if (p.view !== null) this.cameraRig.view = p.view;
    if (p.time) this.lighting.setTimeOfDay(this.parseTime(p.time), true);
    if (q.has('apSpeed')) this.autopilot.targetSpeed = p.apSpeed;
    if (p.autopilot) this.autopilot.setMode(p.autopilot, this.lapTimer.track);
    if (p.spawn) this.physics.reset(p.spawn[0], p.spawn[1], p.spawn[2]);
    if (q.has('hud')) this.hud.setVisible(p.hud);
    if (q.has('pause')) this.paused = p.pause;
    if (q.has('editor')) {
      if (p.editor) this.editor.open();
      else this.editor.close();
    }
    if (p.warp > 0) this.simulate(p.warp);
    for (let i = 0; i < 30; i++) this.cameraRig.update(1 / 30, this.renderState, this.car);
  }

  stats(): Record<string, unknown> {
    const info = this.pipeline.renderer.info;
    const s = this.physics.state;
    return {
      fps: Math.round(this.fps * 10) / 10,
      frameMs: Math.round(this.frameMs * 100) / 100,
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      textures: info.memory.textures,
      geometries: info.memory.geometries,
      programs: info.programs?.length ?? 0,
      particles: this.particles.count,
      time: Math.round(this.time * 100) / 100,
      pos: [s.position.x, s.position.y, s.position.z].map((v) => Math.round(v * 1000) / 1000),
      speed: Math.round(s.forwardSpeed * 100) / 100,
      airborne: s.airborne,
      lap: { ...this.lapTimer.state },
      night: this.lighting.night,
      camera: this.cameraRig.mode,
    };
  }
}

const _fwd = new THREE.Vector3();
