// npm run test:dust. Exercise the real ground and particle buffers without a WebGL context.
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
});
try {
  const load = path => server.ssrLoadModule('/src/' + path + '.ts');
  const { newGardenDef, setActiveGarden } = await load('world/gardenDef');
  const { configureWorld, QUALITY_PRESETS, TICK_DT } = await load('core/config');
  const garden = newGardenDef('Dust', 16, 12);
  setActiveGarden(garden);
  configureWorld(garden.width, garden.depth);
  const { bus } = await load('core/events');
  const { GroundSim } = await load('ground/GroundSim');
  const { Particles } = await load('fx/Particles');
  const ground = new GroundSim();
  const camera = new THREE.Camera();
  const fx = new Particles(new THREE.Scene(), ground, QUALITY_PRESETS.high);
  const pool = fx.puffs;
  ground.onWheelSweep = (c, s) => fx.wheelDust(c, s);
  ground.onEjecta = e => fx.spawn(e);
  const contact = {
    wheel: 2, fwdX: 1, fwdZ: 0, width: 0.068, radius: 0.072, load: 8, slipLong: 0, slipLat: 0,
    speed: 5.5, omega: 5.5 / 0.072, dt: TICK_DT, z0: 0, z1: 0,
  };
  const dry = { ...ground.probe(0, 0), wetness: 0.12, water: 0, grass: 0, loose: 0.004, gravel: 0 };
  function pass(surface = {}, wheel = {}, steps = 120) {
    fx.clear();
    const s = { ...dry, ...surface };
    const c = { ...contact, ...wheel, dt: 1 / steps };
    for (let j = 0; j < steps; j++) {
      c.x0 = j * c.speed / steps - 2.75;
      c.x1 = (j + 1) * c.speed / steps - 2.75;
      fx.wheelDust(c, s);
    }
    return pool.a0.subarray(0, pool.n).reduce((sum, a) => sum + a, 0);
  }

  const dust = pass();
  assert.ok(dust > 0);
  const path = pool.px.slice(0, pool.n);
  assert.ok(path.length > 20);
  for (let j = 1; j < path.length; j++) {
    const gap = path[j] - path[j - 1];
    assert.ok(gap > 0 && gap < pool.trailX[j], 'neighbouring wisps overlap');
  }
  pass({}, {}, 20); // sweeps long enough to cross multiple emission points
  assert.equal(pool.n, path.length);
  path.forEach((x, j) => assert.ok(Math.abs(x - pool.px[j]) < 1e-5, 'spacing follows distance, independent of timestep'));

  const damp = pass({ wetness: 0.38 });
  assert.ok(damp > 0 && damp < dust * 0.25);
  assert.ok(pass({ loose: 0 }) < dust * 0.4);
  assert.ok(pass({ gravel: 0.03 }) < dust * 0.3);
  assert.equal(pass({ grass: 0.95 }), 0);
  assert.equal(pass({ wetness: 0.7 }), 0);
  assert.equal(pass({ water: 0.005 }), 0);
  assert.equal(pass({}, { speed: 0 }), 0);
  assert.ok(pass({}, { speed: 0, slipLong: 4 }) > 0);
  assert.ok(pass({}, { slipLat: 4 }) > dust * 1.5);
  fx.clear();

  // A hard landing shouldn't bypass the same soil and moisture checks.
  function land() {
    fx.update(0.1, camera, 0);
    bus.emit('impact', { target: 'ground', speed: 4, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0 });
    return pool.n;
  }
  ground.grass.fill(1);
  ground.wetness.fill(0.12);
  assert.equal(land(), 0);
  ground.grass.fill(0);
  ground.wetness.fill(0.7);
  assert.equal(land(), 0);
  ground.wetness.fill(0.12);
  assert.ok(land() > 0);
  fx.clear();

  // The last opponent's tyres must carry water independently of the player's.
  ground.loose.fill(0.004);
  ground.gravel.fill(0);
  const c = { ...contact, wheel: 23, x0: -6, x1: -2 };
  ground.applyWheel(c);
  assert.equal(pool.n, 0, 'no trail across a teleport');
  ground.waterDepthProvider = () => 0.02;
  const move = () => {
    c.x0 = c.x1;
    c.x1 += c.speed * c.dt;
    ground.applyWheel(c);
  };
  for (let j = 0; j < 48; j++) move();
  assert.ok(ground.tyreWet[23] > 0.95 && ground.tyreWet[2] === 0);
  assert.ok(fx.stats().sprites > 0, 'standing water still produces spray');
  assert.ok(pool.trailX.subarray(0, pool.n).every(x => x === 0), 'mist only');
  ground.waterDepthProvider = () => 0;
  fx.clear();
  for (let j = 0; j < 120; j++) move();
  assert.ok(pool.n > 0 && pool.a0[0] < pool.a0[pool.n - 1], 'dust returns as the tyre dries');
  for (let j = 0; j < 100; j++) fx.update(1 / 30, camera, 0);
  assert.equal(fx.stats().puffs, 0, 'trail disperses');
  assert.ok(Math.abs(fx.stats().imbalance) < 1e-9);
  console.log('Dust spacing, surface response, slip, wet tyres, spray and settling passed.');
} finally {
  await server.close();
}
