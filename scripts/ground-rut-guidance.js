// Ground-sim rut guidance test (owner: ground-sim). Runs inside the page via scripts/ground-probe.mjs:
//   node scripts/ground-probe.mjs --params "test=1&pause=1&hud=0" --script scripts/ground-rut-guidance.js
// A virtual car (window.__gp.vcar, ground model only) wears a straight wheel line pass after pass with a realistic
// lap-to-lap lateral wander (normal, sigma cm), on the dirt patch and on the lawn. Then the real VehiclePhysics
// drives the line at 5 m/s with a yaw error / a constant steer bias, on the worn ground and again on the fresh
// ground, and the lateral drift after ~5.8 m is compared: worn ruts must hold the car (2 deg: worn drift < 0.6 x
// fresh drift). Also reports the rut cross-section and checks that a consistently used dirt line keeps deepening.
// The probe exits with code 1 when `ok` is false.
(async () => {
  const gp = window.__gp;
  const game = window.__game;
  const g = game.ground;
  const p = game.physics;
  game.paused = true;
  game.autopilot.setMode('off');
  const checks = [];
  const check = (name, ok, value) => checks.push({ name, ok: !!ok, value });
  // straight strips on flat ground, clear of obstacles (car start xs, heading east, drive to xe)
  const STRIP = {
    dirt: { xs: -7.6, xe: -1.8, z: -4.7 }, // dirt patch floor, south of the jump
    lawn: { xs: -1.6, xe: 4.2, z: 0.5 }, // open lawn inside the Garden Loop
  };
  let seed = 12345;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const wear = (S, sigma, passes) => {
    seed = 12345;
    for (let k = 0; k < passes; k++) {
      const dz = sigma * gauss();
      const ax = S.xs - 0.8;
      const bx = S.xe + 0.6;
      gp.vcar({ path: 'line', ax, az: S.z + dz, bx, bz: S.z + dz, speed: 5, seconds: (bx - ax) / 5 - 0.001, particles: false, load: 10.3 });
    }
  };
  /** lateral displacement (mm, + = south) every 0.2 s after launching at 5 m/s from xs with a yaw error / steer */
  const drive = (S, yawDeg, steer) => {
    p.reset(S.xs, S.z, -Math.PI / 2 + (yawDeg * Math.PI) / 180);
    const c = { throttle: 0, steer: 0, handbrake: false };
    for (let i = 0; i < 60; i++) p.step(1 / 120, c);
    const z0 = p.state.position.z;
    p.setForwardSpeed(5);
    const out = [];
    for (let i = 0; i < 120 * 1.2; i++) {
      c.throttle = 0.35;
      c.steer = steer;
      p.step(1 / 120, c);
      g.tick(1 / 120);
      if (i % 24 === 23) out.push(Math.round((p.state.position.z - z0) * 1000));
    }
    return out;
  };
  const section = (S) => {
    const xs = [];
    let deepest = 0;
    for (let d = -0.3; d <= 0.3001; d += 0.02) {
      const x = (S.xs + S.xe) / 2;
      const z = S.z + d;
      const v = (g.heightAt(x, z) - g.sampleField(g.base, x, z)) * 1000;
      deepest = Math.min(deepest, v);
      xs.push(+v.toFixed(1));
    }
    return { xs: xs.join(' '), deepestMm: +deepest.toFixed(1) };
  };
  const coupling = p.groundCoupling;
  const result = {};
  const cases = [
    { name: 'dirt, sigma 3 cm, 120 passes', surf: 'dirt', sigma: 0.03, passes: 120 },
    { name: 'lawn, sigma 4 cm, 150 passes', surf: 'lawn', sigma: 0.04, passes: 150 },
  ];
  for (const cs of cases) {
    const S = STRIP[cs.surf];
    g.reset();
    wear(S, cs.sigma, cs.passes);
    const sec = section(S);
    const f = g.persistentFields();
    const snap = {};
    for (const k in f) snap[k] = f[k].slice();
    const wet = g.wetness.slice();
    const restore = () => {
      for (const k in f) f[k].set(snap[k]);
      g.wetness.set(wet);
      g.markDirty(0, 0, g.nx, g.nz);
      g.version++;
    };
    const row = { ...sec };
    const ratios = {};
    // the test drives must not wear the line themselves
    p.groundCoupling = false;
    for (const [ye, st] of [[2, 0], [-2, 0], [3, 0], [-3, 0], [0, 0.05], [0, -0.05]]) {
      restore();
      const w = drive(S, ye, st);
      g.reset();
      const fr = drive(S, ye, st);
      const r = Math.abs(w[w.length - 1]) / Math.max(1, Math.abs(fr[fr.length - 1]));
      const key = st ? `steer ${st}` : `yaw ${ye}`;
      ratios[key] = +r.toFixed(2);
      row[key] = `worn ${w.join(' ')} | fresh ${fr.join(' ')}`;
    }
    p.groundCoupling = coupling;
    row.ratios = ratios;
    result[cs.name] = row;
    const r2 = (ratios['yaw 2'] + ratios['yaw -2']) / 2;
    check(`${cs.name}: worn ruts hold a 2 deg yaw error (drift < 0.6 x fresh)`, r2 < 0.6, +r2.toFixed(2));
  }
  // a consistently used dry dirt line keeps deepening (~1.5-2 cm after 100-200 passes of the car)
  {
    const S = STRIP.dirt;
    g.reset();
    wear(S, 0.005, 100);
    const d100 = section(S).deepestMm;
    wear(S, 0.005, 100);
    const d200 = section(S).deepestMm;
    result['dirt line depth (mm) after 100 / 200 passes'] = [d100, d200];
    check('dirt line: deeper than 12 mm after 100 passes', d100 < -12, d100);
    check('dirt line: still deepening (200 passes > 100 passes + 2 mm)', d200 < d100 - 2, [d100, d200]);
    check('dirt line: bounded (< 45 mm after 200 passes)', d200 > -45, d200);
  }
  g.reset();
  return { ok: checks.every((c) => c.ok), failed: checks.filter((c) => !c.ok).map((c) => c.name), checks, result };
})()
