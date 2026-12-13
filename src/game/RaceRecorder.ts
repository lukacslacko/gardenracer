// Rolling telemetry, in simulation time. Never write to storage or send anything over the network.
// Only materialise the JSON arrays when the player requests a download.
import { TICK_HZ } from '../core/config';
import { bus } from '../core/events';
import type { ControlInput, TrackDef, VehicleState } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import { trackSignature } from '../track/trackGeom';
import { settings, settingsMeta } from '../ui/settings';
import { activeGarden, gardenFile } from '../world/gardenDef';
import type { Game } from './Game';
import { CAR_NAMES, MAX_OPPONENTS, type Opponents } from './Opponents';

const HZ = 20;
const CAPACITY = 180 * HZ;
const MODES = ['player', 'autopilot', 'marshal', 'race', 'follow', 'pass', 'defend', 'reverse', 'rescue', 'detour'];
const COLUMNS = [
  'x', 'y', 'z', 'qx', 'qy', 'qz', 'qw', 'vx', 'vy', 'vz', 'forwardSpeed',
  'steer', 'throttle', 'handbrake', 'airborne', 'meanGrip', 'meanGrass', 'meanGravel', 'maxWater', 'maxSlipSpeed',
  'rutFL', 'rutFR', 'rutRL', 'rutRR', 'mode', 'skill', 'lineDistance', 'lineOffset', 'targetOffset', 'targetSpeed', 'trafficLimit',
];

type World = Pick<Game, 'time' | 'ground' | 'lapTimer' | 'opponents' | 'physics' | 'autopilot'>;
type Opponent = Opponents['active'][number];

function setup(game: World) {
  const { carTopSpeed, carAccel, carTurning, carLock, steerSpeed, tractionAssist, throttleLimit } = settings;
  const { skill, carFactor } = game.opponents;
  return { carTopSpeed, carAccel, carTurning, carLock, steerSpeed, tractionAssist, throttleLimit, aiSkill: skill, aiCar: carFactor };
}

interface Sample {
  time: number;
  lap: number;
  nextGate: number;
  setup: ReturnType<typeof setup>;
  count: number;
  data: Float32Array;
}

function capture(row: Float32Array, index: number, ground: GroundSim, s: VehicleState, ctl: ControlInput | null,
                 mode: string, car?: Opponent): void {
  let i = index * COLUMNS.length;
  const { position: p, velocity: v, quaternion: q, wheels } = s;
  row[i++] = p.x; row[i++] = p.y; row[i++] = p.z;
  row[i++] = q.x; row[i++] = q.y; row[i++] = q.z; row[i++] = q.w;
  row[i++] = v.x; row[i++] = v.y; row[i++] = v.z;
  row[i++] = s.forwardSpeed;
  row[i++] = ctl?.steer ?? 0;
  row[i++] = ctl?.throttle ?? 0;
  row[i++] = Number(!!ctl?.handbrake);
  row[i++] = Number(s.airborne);
  let grip = 0, grass = 0, gravel = 0, water = 0, slip = 0;
  for (const w of wheels) {
    grip += w.surface.mu;
    grass += w.surface.grass;
    gravel += w.surface.gravel;
    water = Math.max(water, w.surface.water);
    slip = Math.max(slip, w.slipSpeed);
  }
  row[i++] = grip / 4;
  row[i++] = grass / 4;
  row[i++] = gravel / 4;
  row[i++] = water;
  row[i++] = slip;
  for (const w of wheels) row[i++] = w.contact ? ground.deformationAt(w.contactPoint.x, w.contactPoint.z) : NaN;
  row[i++] = MODES.indexOf(mode);
  row[i++] = car?.driver.skill ?? NaN;
  row[i++] = car?.onLine.s ?? NaN;
  row[i++] = car?.onLine.off ?? NaN;
  row[i++] = car?.driver.targetOffset ?? NaN;
  row[i++] = car?.driver.targetSpeed ?? NaN;
  row[i++] = car?.driver.trafficLimit ?? NaN;
}

export class RaceRecorder {
  private track = '';
  private readonly samples: Sample[] = [];
  private written = 0;
  private ticks = 0;
  private time = 0;
  private version = -1;
  private config!: ReturnType<typeof setup>;
  private readonly events: { time: number; type: string; data: unknown }[] = [];

  constructor() {
    const log = (type: string, data: unknown) => {
      if (this.events.length === 2048) this.events.shift();
      this.events.push({ time: this.time, type, data });
    };
    bus.on('impact', e => { if (e.target === 'car' || e.speed > 1) log('impact', e); });
    bus.on('carReset', e => log('carReset', e));
    bus.on('groundReset', e => log('groundReset', e));
    bus.on('lap', e => log('lap', e));
  }

  get hasSamples(): boolean { return this.written > 0; }

  setTrack(t: TrackDef | null): void {
    const key = t ? t.id + '/' + trackSignature(t) : '';
    if (key === this.track) return;
    this.track = key;
    this.written = this.ticks = this.events.length = 0;
  }

  tick(game: World, ctl: ControlInput | null): void {
    this.time = game.time;
    if (this.ticks++ % (TICK_HZ / HZ) !== 0) return;
    if (this.version !== settingsMeta.version) {
      this.version = settingsMeta.version;
      this.config = setup(game);
    }
    const idx = this.written++ % CAPACITY;
    const frame = this.samples[idx] ??= {
      time: 0, lap: 0, nextGate: 0, setup: this.config, count: 0,
      data: new Float32Array(COLUMNS.length * (1 + MAX_OPPONENTS)),
    };
    frame.time = game.time;
    frame.lap = game.lapTimer.state.lap;
    frame.nextGate = game.lapTimer.state.nextGate;
    frame.setup = this.config;
    frame.count = 1;
    const mode = !ctl ? 'marshal' : game.autopilot.mode === 'off' ? 'player' : 'autopilot';
    capture(frame.data, 0, game.ground, game.physics.state, ctl, mode);
    for (const car of game.opponents.active) {
      capture(frame.data, frame.count++, game.ground, car.physics.state, car.ctl, car.driver.mode, car);
    }
  }

  export(game: World) {
    const start = Math.max(0, this.written - CAPACITY);
    const frames = [];
    const setups: Sample['setup'][] = [];
    const round = (n: number) => Math.round(n * 10000) / 10000;
    for (let n = start; n < this.written; n++) {
      const f = this.samples[n % CAPACITY];
      if (f.setup !== setups.at(-1)) setups.push(f.setup);
      const cars = [];
      for (let k = 0; k < f.count; k++) {
        const i = k * COLUMNS.length;
        cars.push(Array.from(f.data.subarray(i, i + COLUMNS.length), round));
      }
      frames.push({ time: round(f.time), lap: f.lap, nextGate: f.nextGate, setup: setups.length - 1, cars });
    }
    const from = frames[0]?.time ?? game.time;
    return {
      format: 'gardenracer-race', version: 1, sampleRateHz: HZ,
      garden: gardenFile(activeGarden()), track: game.lapTimer.track, setups,
      units: 'm, s, m/s. carTopSpeed in km/h. Zero-based gate, setup and mode indices. Negative targetSpeed or trafficLimit means inactive.',
      carOrder: CAR_NAMES, modes: MODES, columns: COLUMNS, frames,
      events: this.events.filter(e => e.time >= from),
    };
  }
}
