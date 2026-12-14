// npm run test:circuits. Use the actual track store, keyboard controls, physics, wear and lap timer.
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { createServer } from 'vite';

const data = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) },
});
globalThis.document = { addEventListener() {} };

const spacing = 0.04;
async function drive(load, track, path, ground) {
  const { TICK_DT: dt } = await load('core/config');
  const { Input } = await load('game/Input');
  const { LapTimer } = await load('track/LapTimer');
  const { startPose } = await load('track/trackGeom');
  const { CAR_PRESETS, settings } = await load('ui/settings');
  const { VehiclePhysics } = await load('vehicle/VehiclePhysics');
  const { DEFAULT_SPEC } = await load('vehicle/VehicleSpec');
  const setup = CAR_PRESETS.find(p => p.name === '20 km/h').setup;
  assert.deepEqual(setup, { carTopSpeed: 20, carAccel: 0.5, carTurning: 1, carLock: 1 });
  Object.assign(settings, setup);
  ground.reset();
  const car = new VehiclePhysics(ground, structuredClone(DEFAULT_SPEC));
  const start = startPose(track);
  car.setTuning(setup.carTopSpeed, setup.carAccel, setup.carTurning, setup.carLock);
  car.reset(start.x, start.z, start.yaw);
  const timer = new LapTimer();
  timer.setTrack(track);
  const keys = {};
  const input = new Input({ addEventListener: (name, fn) => { keys[name] = fn; } });
  input.vehicle = car.state;
  keys.keydown({ code: 'KeyW' });

  // Follow the centreline with left, right or neither. Reconsider the keys every 8 frames at 60 Hz.
  // Only the normal keyboard filters and traction assist modulate the controls.
  const dir = track.gates[0].dir;
  const dist = p => Math.hypot(p.x - car.state.position.x, p.z - car.state.position.z);
  let index = path.reduce((best, p, i) => dist(p) < dist(path[best]) ? i : best, 0);
  const ahead = n => (index + dir * n + path.length) % path.length;
  const fwd = new Vector3();
  let deviation = 0;
  for (let tick = 0; tick * dt < 75 && timer.state.lap < 3; tick++) {
    if (tick % 2 === 0) {
      let best = index;
      for (let j = -5; j < 10; j++) if (dist(path[ahead(j)]) < dist(path[best])) best = ahead(j);
      index = best;
      deviation = Math.max(deviation, dist(path[index]));
      if (tick % 16 === 0) {
        const speed = Math.abs(car.state.forwardSpeed);
        const look = 1.04 + 0.26 * speed;
        const target = path[ahead(Math.round(look / spacing))];
        const { x, z } = car.state.position;
        fwd.set(0, 0, -1).applyQuaternion(car.state.quaternion);
        const lateral = fwd.x * (target.z - z) - fwd.z * (target.x - x);
        const angle = Math.atan(2 * lateral * car.spec.wheelbase / (look * look));
        const turn = angle / car.steerLimit(speed) - input.control.steer * 0.47;
        keys.keyup({ code: 'KeyA' });
        keys.keyup({ code: 'KeyD' });
        if (Math.abs(turn) > 0.07) keys.keydown({ code: turn > 0 ? 'KeyD' : 'KeyA' });
      }
      input.poll(2 * dt);
    }
    car.step(dt, input.control);
    ground.tick(dt);
    timer.tick(dt, car.prevPosition, car.state.position, car.state.quaternion);
    assert.equal(timer.missedGate, -1, track.id + ' missed a gate');
  }
  assert.equal(timer.state.lap, 3, track.id + ' did not finish in time');
  assert.ok(deviation < 1.1, track.id + ' left the lane');
  console.log(track.name, '3 laps, best', timer.state.bestLap.toFixed(2), 's, max centre offset', deviation.toFixed(2), 'm');
}

// Layout and track modules read the active garden on first import, as they do on a page reload.
for (const id of ['orchard', 'orchard-short', 'default', 'copy-orchard', 'copy-orchard-short', 'copy-default']) {
  const server = await createServer({
    configFile: false, appType: 'custom', server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const load = name => server.ssrLoadModule('/src/' + name + '.ts');
    const { circuitById, circuitGarden, circuitSegments } = await load('world/circuits');
    const { setActiveGarden, GardenStore, sanitizeGarden } = await load('world/gardenDef');
    const { configureWorld } = await load('core/config');
    const { editableBackGarden } = await load('world/backGarden');
    const original = id.replace(/^copy-/, '');
    const design = circuitById(original);
    const garden = design ? circuitGarden(design) : editableBackGarden();
    if (id !== original) {
      // Move one object and remove another before reloading. Object IDs remain gate anchors.
      const [moved, removed, ...rest] = garden.scenery;
      const scenery = [{ ...moved, x: moved.x + 0.2 }, ...rest];
      GardenStore.save({ ...garden, id, basedOn: original, scenery });
      const copy = GardenStore.get(id);
      assert.equal(copy.scenery.length, scenery.length);
      assert.equal(copy.basedOn, original);
      assert.equal(sanitizeGarden({ ...copy, scenery: undefined }).scenery.length, 0);
      setActiveGarden(copy);
      configureWorld(copy.width, copy.depth);
      const { OBSTACLE_BY_ID } = await load('world/layout');
      assert.equal(OBSTACLE_BY_ID.get(moved.id).x, moved.x + 0.2);
      assert.ok(!OBSTACLE_BY_ID.has(removed.id));
      assert.notEqual(garden.scenery[0].x, copy.scenery[0].x);
    } else if (design) {
      setActiveGarden(garden);
      configureWorld(design.width, design.depth);
    }
    const { TrackStore } = await load('track/TrackStore');
    const { validateTrack } = await load('track/trackGeom');
    const store = new TrackStore();
    const prefix = id === original ? '' : id + '-';
    if (!design) {
      assert.deepEqual(store.list().map(t => t.id), [prefix + 'builtin-dirt-oval']);
      assert.equal(store.activeId, prefix + 'builtin-dirt-oval');
      console.log(id, 'Dirt Patch Oval only');
      continue;
    }
    const [forward, reverse] = store.list();
    assert.equal(forward.id, prefix + original + '-forward');
    assert.equal(store.list().length, 2);
    assert.equal(forward.gates.length, 15);
    for (const t of store.list()) assert.deepEqual(validateTrack(t), []);
    assert.deepEqual(reverse.gates, [forward.gates[0], ...forward.gates.slice(1).reverse()].map(g => ({ ...g, dir: -g.dir })));
    assert.equal(store.activeId, forward.id);
    TrackStore.selectForGarden(id, reverse.id);
    assert.equal(new TrackStore().activeId, reverse.id);
    console.log(id, 'both directions valid');

    if (id === 'orchard-short') {
      const { GroundSim } = await load('ground/GroundSim');
      const ground = new GroundSim();
      const path = circuitSegments(design).flatMap(segment => [...segment.samples(spacing)]);
      for (const t of store.list()) await drive(load, t, path, ground);
    }
  } finally {
    await server.close();
  }
}
