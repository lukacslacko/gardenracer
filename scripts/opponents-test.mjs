// npm run test:opponents. Run the game simulation in Node, including wheel wear and car contacts.
// Each garden gets a fresh module graph because layout.ts reads the chosen garden at import time.
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createServer } from 'vite';

// Keep the lap timer's records out of Node's persistent storage.
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem() {} } });

const gate = (x, z, dx, dz) => ({ a: { x: x - dx, z: z - dz }, b: { x: x + dx, z: z + dz }, dir: 0 });
const setup = { carTopSpeed: 55, carAccel: 0.85, carTurning: 0.9, carLock: 1 };

// A car closing on a slower rival across the lap seam. Compare the same move
// with a flooded left lane, then a third car coming up on the dry side.
function checkTraffic(Racecraft) {
  const row = value => new Float32Array(80).fill(value);
  const line = { length: 20, n: 80, tx: row(1), tz: row(0), k: row(0), left: row(2), right: row(2) };
  const route = { line, off: row(0), cost: (_i, off) => off < -0.4 ? 2 : 0 };
  const me = { s: 19, idx: 76, v: 5, off: 0, lateral: 0, hx: 1, hz: 0, busy: false };
  const leader = { ...me, s: 0.8, idx: 3, v: 3 };
  const third = { ...me, s: 18, idx: 72, v: 7, off: 0.65 };
  const ai = new Racecraft();
  ai.update(route, me, [leader], 1, 6);
  assert.ok(ai.mode === 'pass' && ai.target > 0, 'choose the dry side across the lap seam');
  ai.update(route, me, [leader, third], 1, 6);
  assert.ok(ai.mode === 'follow' && ai.speed < Infinity, 'abandon the pass when a faster car takes the gap');
  ai.reset();
  line.k.fill(0.25);
  ai.update(route, me, [{ ...third, s: 17, off: 0 }], 1, 6);
  assert.ok(ai.mode === 'defend' && ai.target > 0, 'defend the inside under pressure');
  ai.update(route, me, [{ ...third, s: 18.9, off: 0.5 }], 1, 6);
  assert.ok(ai.target < 0, 'leave room once the rival is alongside');

  // Our side narrows near an obstacle. Tuck in behind an equally fast car,
  // but clear a much slower car while there is still room.
  const outside = { ...me, off: 0.65 };
  line.right[2] = 0.7;
  ai.reset();
  ai.update(route, outside, [me], 1, 6);
  assert.ok(ai.speed < me.v, 'avoid getting squeezed against a gate post');
  ai.update(route, outside, [{ ...me, v: 0 }], 1, 6);
  assert.equal(ai.speed, Infinity);
}

// Change only height on the dirt straight. The planner should notice the deep
// wheel grooves on its next survey, then use the middle again after a garden reset.
function checkWear(TerrainLine, line, ground) {
  ground.reset();
  const plan = new TerrainLine(line, ground);
  let middle = 0;
  for (let i = 0; i < line.n; i++) {
    if (line.z[i] >= -2.7 || Math.abs(line.x[i]) > 4) continue;
    if (Math.abs(line.x[i]) < Math.abs(line.x[middle])) middle = i;
    const col = Math.floor((line.x[i] - ground.minX) / ground.cell);
    for (const side of [-1, 1]) {
      const row = Math.floor((line.z[i] + side * 0.18 - ground.minZ) / ground.cell);
      for (let j = row - 2; j <= row + 2; j++) {
        const k = j * ground.nx + col;
        ground.height.fill(ground.base[k] - 0.025, k - 7, k + 8);
      }
    }
  }
  const refresh = () => {
    for (let i = 0; i < line.n; i += 2) plan.update();
    return Math.abs(plan.off[middle]);
  };
  assert.ok(refresh() > 0.1, 'leave the deep grooves');
  ground.reset();
  assert.ok(refresh() < 0.05, 'return to the restored dirt');
}

// A player sideways on a gravel straight, either stopped or still sliding across
// the line. The opponent must also recover in time for the next gate.
function checkSpins(dt, bus, ground, player, opponents, track) {
  const idle = { throttle: 0, steer: 0, handbrake: false };
  let hits = 0;
  const stop = bus.on('impact', e => { if (e.target === 'car') hits++; });
  const car = opponents.active[0];
  for (const lateral of [0, 3, -3]) {
    ground.reset();
    opponents.setTrack(track);
    opponents.regroup();
    car.physics.reset(-5, -3, -Math.PI / 2);
    car.physics.setForwardSpeed(7);
    player.reset(0, -3 - Math.sign(lateral) * 0.65, lateral < 0 ? 0 : Math.PI);
    player.setForwardSpeed(Math.abs(lateral));
    const state = car.physics.state;
    let passingSpeed = 0, minSpeed = Infinity;
    for (let tick = 0; tick < 2 / dt && state.position.x < 6; tick++) {
      player.step(dt, idle);
      opponents.step(dt);
      opponents.contacts(dt);
      ground.tick(dt);
      if (!passingSpeed) {
        minSpeed = Math.min(minSpeed, state.forwardSpeed);
        if (state.position.x > 0.6) passingSpeed = state.forwardSpeed;
      }
    }
    console.log('gravel pass', { lateral, minSpeed: +minSpeed.toFixed(2), passingSpeed: +passingSpeed.toFixed(2), hits });
    assert.ok(minSpeed > 5 && passingSpeed > 7 && !hits, 'pass a sideways car without crawling or contact');
    assert.ok(state.position.x >= 6 && Math.abs(state.position.z + 3) < 1.2, 'make the next gate after passing');
  }
  stop();
}

// Exercise the full buffer without running another three minutes of physics.
async function checkRecording(load, world, dt) {
  const { RaceRecorder } = await load('game/RaceRecorder');
  const { settings, saveSettings } = await load('ui/settings');
  const { bus } = await load('core/events');
  assert.equal(settings.sound, false);
  assert.equal(settings.showGatePointer, false);
  assert.equal(settings.showMinimap, true);
  const recorder = new RaceRecorder();
  const ctl = { steer: -0.5, throttle: 1, handbrake: false };
  const track = world.lapTimer.track;
  recorder.setTrack(track);
  for (let i = 0; i < Math.round(181 / dt); i++) {
    world.time = i * dt;
    if (i === 1000) {
      settings.carTopSpeed = 42;
      saveSettings();
      bus.emit('carReset', { inPlace: true });
    }
    recorder.tick(world, ctl);
  }
  recorder.setTrack({ ...track, name: 'Renamed' });
  const data = recorder.export(world);
  assert.equal(data.frames.length, 180 * data.sampleRateHz);
  assert.equal(data.frames[0].time, 1);
  assert.equal(data.frames.at(-1).time, 180.95);
  assert.equal(data.setups[data.frames.at(-1).setup].carTopSpeed, 42);
  assert.equal(data.events[0].type, 'carReset');
  assert.ok(data.garden.paint && data.track.gates.length === 6);
  const [me, ai] = data.frames.at(-1).cars;
  assert.equal(me[data.columns.indexOf('steer')], -0.5);
  assert.equal(data.modes[ai[data.columns.indexOf('mode')]], world.opponents.active[0].driver.mode);
  assert.ok(ai[data.columns.indexOf('targetSpeed')] > 0);
  recorder.setTrack({ ...track, gates: track.gates.slice(1) });
  assert.equal(recorder.export(world).frames.length, 0);
}

async function race(name, seconds, count = 1) {
  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'skip-car-rendering',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('/vehicle/CarModel.ts')) return "import { Group } from 'three'; export class CarModel { root = new Group() }";
      },
    }],
  });
  try {
    const load = (path) => server.ssrLoadModule('/src/' + path + '.ts');
    const { newGardenDef, setActiveGarden, encodePaint, paintDims, PAINT } = await load('world/gardenDef');
    const { configureWorld, TICK_DT: dt, QUALITY_PRESETS } = await load('core/config');
    const { bus } = await load('core/events');
    let track = {
      id: name, name,
      gates: [
        gate(-6, -3, 0, 1), gate(6, -3, 0, 1), gate(9, 0, 1, 0),
        gate(6, 3, 0, 1), gate(-6, 3, 0, 1), gate(-9, 0, 1, 0),
      ],
    };
    if (name === 'Orchard Circuit') {
      const { circuitGarden, circuitById } = await load('world/circuits');
      const { DEFAULT_GARDEN_ID, GardenStore } = await load('world/gardenDef');
      assert.equal(GardenStore.activeId, DEFAULT_GARDEN_ID);
      const garden = circuitGarden(circuitById(GardenStore.activeId));
      setActiveGarden(garden);
      configureWorld(garden.width, garden.depth);
      const { TrackStore } = await load('track/TrackStore');
      const store = new TrackStore();
      track = store.get(store.activeId);
      assert.equal(track.id, 'orchard-forward');
    } else {
      const garden = newGardenDef(name, 24, 14);
      garden.bumpiness = 0;
      garden.lamps = 'none';
      const { w, h } = paintDims(garden.width, garden.depth);
      const paint = new Uint8Array(w * h).fill(name === 'gravel' ? PAINT.gravel : PAINT.dirt);
      if (name === 'mixed') {
        // Gravel on the reference line, with a shorter move to firm dirt on the left.
        for (let j = 36; j < 47; j++) paint.fill(PAINT.gravel, j * w + 66, j * w + 175);
      }
      garden.paint = encodePaint(paint);
      if (name === 'open puddle') garden.puddles = [{ x: 0, z: -3, rx: 1.45, rz: 1.15, rot: 0 }];
      if (name === 'wet turn') {
        // No way round. The lip used to trigger a jump with zero run-out and a permanent stop.
        garden.puddles = [{ x: 8.32, z: -0.25, rx: 0.52, rz: 0.5, rot: 0 }];
        track.gates[2] = gate(8.32, 0, 0.38, 0);
      }
      setActiveGarden(garden);
      configureWorld(garden.width, garden.depth);
    }
    const { GroundSim } = await load('ground/GroundSim');
    const { VehiclePhysics } = await load('vehicle/VehiclePhysics');
    const { Opponents } = await load('game/Opponents');
    const { LapTimer } = await load('track/LapTimer');
    const { PuddleWater } = await load('world/Water');
    const { PUDDLES } = await load('world/layout');
    const scene = new THREE.Scene(), camera = new THREE.Camera(), wind = new THREE.Vector4();
    const ground = new GroundSim();
    const water = PUDDLES.map(p => new PuddleWater(p, ground, null, scene, QUALITY_PRESETS.low));
    ground.waterDepthProvider = (x, z) => {
      let depth = 0;
      for (const p of water) depth = Math.max(depth, p.depthAt(x, z));
      return depth;
    };
    const player = new VehiclePhysics(ground);
    player.reset(0, 0, 0);
    const opponents = new Opponents(scene, ground, QUALITY_PRESETS.low, player);
    opponents.setTrack(track);
    if (name === 'Orchard Circuit' && count === 1) {
      const { settings } = await load('ui/settings');
      assert.deepEqual([settings.carTopSpeed, settings.carAccel, settings.carTurning, settings.carLock], [20, 0.5, 1, 1]);
      opponents.configure(settings.opponents, settings.aiSkill, settings.aiCar, settings);
      assert.deepEqual(opponents.active.map(o => o.driver.skill), [1, 1, 1]);
      assert.equal(opponents.carFactor, 1);
      assert.equal(water.length, 3);
      for (const [x, z] of [[-6.35, -9.95], [8.38, -1.94]]) {
        assert.equal(ground.waterDepthProvider(x, z), 0, 'dry racing line');
        assert.ok(ground.waterDepthProvider(x, z + 0.85) > 0.01, 'water reaches the dirt shoulder');
      }
    } else opponents.configure(count, count > 1 ? 0.6 : 1, 1, setup);
    const cars = opponents.active;
    const line = opponents.racingLine;
    const timers = cars.map(() => {
      const timer = new LapTimer();
      timer.setTrack(track);
      return timer;
    });
    if (name === 'duel') {
      checkTraffic((await load('game/Racecraft')).Racecraft);
      cars[0].driver.skill = 0.1;
      cars[1].driver.skill = 1;
      for (const car of cars) car.driver.replan();
    }
    if (name === 'parked') player.reset(line.x[0], line.z[0], 0);

    let depth = 0, impacts = 0, passed = false;
    const crossings = [];
    const modes = new Set();
    bus.on('impact', e => { if (e.target === 'car') impacts++; });
    for (let tick = 0; tick < Math.round(seconds / dt); tick++) {
      opponents.step(dt);
      opponents.contacts(dt);
      ground.tick(dt);
      if (tick % 4 === 0) for (const p of water) p.update(4 * dt, tick * dt, camera, player.state, wind);
      for (const [i, car] of cars.entries()) {
        const { state, prevPosition } = car.physics;
        timers[i].tick(dt, prevPosition, state.position, state.quaternion);
        assert.ok(Number.isFinite(state.position.x + state.position.z + car.ctl.steer + car.ctl.throttle));
        modes.add(car.driver.mode);
        for (const wheel of state.wheels) depth = Math.max(depth, wheel.surface.water);
        if (prevPosition.x < 0 && state.position.x >= 0 && state.position.z < -1) crossings.push(state.position.z);
      }
      if (name === 'duel') {
        const gain = (cars[1].driver.laps - cars[0].driver.laps) * line.length + cars[1].onLine.s - cars[0].onLine.s;
        if (gain > 0.8) passed = true;
      }
    }
    // Count real gate crossings, not the driver's nearest-point lap estimate.
    const laps = timers.map(t => t.state.lap);
    console.log(name, { laps, impacts, maxWaterMm: Math.round(depth * 1000) });
    assert.ok(cars.every(car => car.driver.rescues === 0), name + ' needed a marshal');
    if (name === 'gravel') checkSpins(dt, bus, ground, player, opponents, track);
    if (name === 'mixed') await checkRecording(load, {
      time: 0, physics: player, opponents, ground, lapTimer: timers[0], autopilot: { mode: 'off' },
    }, dt);
    if (name === 'duel') checkWear((await load('game/TerrainLine')).TerrainLine, line, ground);
    return { laps, crossings, depth, modes, passed, impacts };
  } finally {
    await server.close();
  }
}

const open = await race('open puddle', 28);
assert.ok(open.laps[0] >= 3 && open.depth < 0.01, 'avoid the deep water in open space');
const wet = await race('wet turn', 26);
assert.ok(wet.laps[0] >= 3 && wet.depth > 0.01, 'keep moving through the flooded gate');
const mixed = await race('mixed', 26);
assert.ok(mixed.laps[0] >= 2 && mixed.crossings.length >= 2 && mixed.crossings.every(z => z < -3.55), 'use the firmer shoulder');
const gravel = await race('gravel', 48);
const spread = Math.max(...gravel.crossings) - Math.min(...gravel.crossings);
assert.ok(gravel.laps[0] >= 4 && spread > 0.2 && spread < 1.2, 'vary the line without weaving off course');
const duel = await race('duel', 13, 2);
assert.ok(duel.modes.has('pass') && duel.passed && !duel.impacts, 'complete a clean overtake');
const parked = await race('parked', 20);
assert.ok(parked.laps[0] >= 1, 'get round a stopped player');
const firstRace = await race('Orchard Circuit', 75);
assert.ok(firstRace.laps.every(n => n >= 2), 'default opponents can complete the new course');
const pack = await race('Orchard Circuit', 66, 5);
assert.ok(pack.laps.every(n => n >= 2) && pack.modes.has('defend'), 'race through all gates in traffic');
