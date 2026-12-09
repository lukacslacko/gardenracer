// Ground-sim self test (owner: ground-sim). Runs inside the page via scripts/ground-probe.mjs:
//   node scripts/ground-probe.mjs --params "test=1&pause=1" --script scripts/ground-selftest.js
// Drives a virtual car (window.__gp.vcar, independent of the physics module) and checks volume conservation,
// rut/berm formation, ejecta kinematics, robustness against garbage input, cost, persistence round trip and
// step-size independence. The probe exits with code 1 when `ok` is false.
(async () => {
  const gp = window.__gp;
  const game = window.__game;
  const g = game.ground;
  const checks = [];
  const check = (name, ok, value) => checks.push({ name, ok: !!ok, value });
  const S = () => ({ height: 0, nx: 0, ny: 1, nz: 0, grass: 0, grassFlat: 0, gravel: 0, loose: 0, compaction: 0, wetness: 0, water: 0, mu: 0, rollingResistance: 0, softness: 0 });

  g.reset();
  g.resetStats();
  // 1. ruts + berms on the dirt patch, conservation
  gp.vcar({ path: 'circle', cx: -4.5, cz: -4.2, r: 2.3, dir: 1, speed: 5, seconds: 20, spin: 0.3, slide: 0.3 });
  const prof1 = gp.profile(-4.5 + 2.3 - 0.4, -4.2, -4.5 + 2.3 + 0.4, -4.2, 40);
  const prof = prof1.map((s) => s.d);
  check('rut depth (mm) < -4', Math.min(...prof) < -4, Math.min(...prof));
  check('berm height (mm) > 0.5', Math.max(...prof) > 0.5, Math.max(...prof));
  // the used line is swept clean and packed, the loose soil collects beside it ("marbles")
  const lineL = Math.max(prof1[11].L, prof1[29].L);
  check('dirt: wheel lines swept clean (loose mm < 1)', lineL < 1, lineL);
  const looseP = g.sampleField(g.loose0, -4.5 + 2.3 + 0.18, -4.2) * 1000;
  const looseMax = Math.max(...prof1.map((s) => s.L));
  check('dirt: loose soil collects beside the line (mm > pristine + 1)', looseMax > looseP + 1, [looseP, looseMax]);
  let bal = g.volumeBalance();
  check('volume residual < 1e-6 m3', Math.abs(bal.residual) < 1e-6, bal.residual);
  check('cost: applyWheel avg < 0.05 ms', g.stats.applyWheelMsTotal / g.stats.applyWheelCalls < 0.05, g.stats.applyWheelMsTotal / g.stats.applyWheelCalls);
  check('cost: tick avg < 0.5 ms', g.stats.tickMs < 0.5, g.stats.tickMs);

  // 2. drift: berm on the outside of the corner
  gp.vcar({ path: 'circle', cx: -6.2, cz: -3.0, r: 1.2, dir: -1, speed: 3.5, seconds: 10, spin: 1.2, slide: 1.0 });
  const dp = gp.profile(-6.2 + 1.2 - 0.4, -3.0, -6.2 + 1.2 + 0.4, -3.0, 40).map((s) => s.d);
  const inner = Math.max(...dp.slice(0, 26));
  const outer = Math.max(...dp.slice(26));
  check('drift: outer berm > inner berm', outer > inner, [inner, outer]);

  // 3. ejecta kinematics: wheelspin launch throws dirt backwards and up
  const rec = [];
  const orig = g.onEjecta;
  g.onEjecta = (e) => { rec.push({ ...e }); orig && orig(e); };
  gp.vcar({ path: 'line', ax: -1.5, az: -6.0, bx: -3.0, bz: -6.0, speed: 1.5, seconds: 0.8, spin: 6 });
  g.onEjecta = orig;
  const dirt = rec.filter((e) => e.kind === 'dirt');
  const vLong = dirt.reduce((a, e) => a - e.vx, 0) / Math.max(1, dirt.length); // heading is -x
  const vy = dirt.reduce((a, e) => a + e.vy, 0) / Math.max(1, dirt.length);
  check('launch roost: dirt ejecta emitted', dirt.length > 20, dirt.length);
  check('launch roost: thrown backwards (m/s < -1)', vLong < -1, vLong);
  check('launch roost: thrown upwards (m/s > 1)', vy > 1, vy);

  // 4. lawn & gravel
  gp.vcar({ path: 'line', ax: -1, az: -0.5, bx: -1, bz: 4, speed: 4, seconds: 10, spin: 0.1 });
  const lawn = g.sample(-1 + 0.18, 1, S());
  check('lawn flattened in the wheel line', lawn.grassFlat > 0.5, lawn.grassFlat);
  const worn = g.sampleField(g.grass0, -1 + 0.18, 1) - lawn.grass;
  check('lawn: turf worn by ~9 rolling passes (cover lost > 0.08)', worn > 0.08, worn);
  gp.vcar({ path: 'line', ax: -13, az: 7, bx: -9.5, bz: 7, speed: 4, seconds: 30, spin: 0.2 });
  const gl = g.sample(-11, 7 + 0.18, S());
  check('gravel thinned in the wheel line (mm < 20)', gl.gravel < 0.02, gl.gravel * 1000);
  const gv0 = g.sampleField(g.gravel0, -11, 7 + 0.18) * 1000;
  const gvMax = Math.max(...gp.profile(-11, 7 - 0.4, -11, 7 + 0.4, 40).map((s) => s.G));
  check('gravel: windrows beside the wheel lines (mm > pristine + 8)', gvMax > gv0 + 8, [gv0, gvMax]);
  const mud = g.sample(-5.6, -5.9, S());
  check('puddle is slippery & draggy', mud.mu < 0.55 && mud.rollingResistance > 0.15, [mud.mu, mud.rollingResistance]);

  // 5. garbage input
  const c = { wheel: 0, x0: 0, z0: 0, x1: 0, z1: 0, fwdX: 0, fwdZ: -1, width: 0.068, radius: 0.072, load: 10, slipLong: 0, slipLat: 0, speed: 0, omega: 0, dt: 1 / 120 };
  for (const b of [NaN, Infinity, -Infinity, 1e30, -1e30, 0, -5]) {
    for (const key of Object.keys(c)) {
      const cc = { ...c, x0: 13.98, z0: 9.98, x1: 14.0, z1: 10.0 };
      cc[key] = b;
      g.applyWheel(cc);
    }
  }
  for (let i = 0; i < 240; i++) {
    g.applyWheel({ ...c, wheel: 3, x0: 13.9, z0: 0, x1: 13.9, z1: 0, fwdX: 1, fwdZ: 0, slipLong: 60, slipLat: 20, load: 80 });
    g.tick(1 / 120);
  }
  g.deposit(NaN, 0, 1e-6, 'dirt');
  g.deposit(100, 100, 1e-6, 'dirt', 5);
  g.deposit(0, 0, Infinity, 'gravel');
  gp.settle(1);
  const bad = gp.finiteCheck();
  check('all fields finite after garbage input', Object.keys(bad).length === 0, bad);
  bal = g.volumeBalance();
  check('volume residual after garbage < 1e-6 m3', Math.abs(bal.residual) < 1e-6, bal.residual);

  // 6. persistence round trip
  const P = game.persistence;
  const f = g.persistentFields();
  const snap = {};
  for (const [k, a] of Object.entries(f)) snap[k] = a.slice();
  await P.save();
  g.reset();
  const loaded = await P.load();
  let maxErrH = 0;
  for (let i = 0; i < f.height.length; i++) maxErrH = Math.max(maxErrH, Math.abs(f.height[i] - snap.height[i]));
  check('persistence: loaded', loaded, loaded);
  check('persistence: height error < 0.1 mm', maxErrH < 1e-4, maxErrH);
  check('persistence: compressed size < 1 MB', P.stats.lastSaveBytes < 1e6, P.stats.lastSaveBytes);
  await P.clear();
  g.reset();
  check('persistence: nothing after clear', !(await P.load()), null);

  // 7. dirty tracking: every changed cell must be inside a reported rect (after relaxation went idle)
  g.reset();
  g.takeDirtyRects();
  const before = { h: g.height.slice(), gr: g.grass.slice(), gf: g.grassFlat.slice(), gv: g.gravel.slice(), w: g.wetness.slice() };
  const cover = new Uint8Array(g.nx * g.nz);
  const collect = () => {
    for (const r of g.takeDirtyRects()) for (let j = r.j0; j < r.j1; j++) cover.fill(1, j * g.nx + r.i0, j * g.nx + r.i1);
  };
  for (let s = 0; s < 40; s++) {
    gp.vcar({ path: 'circle', cx: -6.0, cz: -4.5, r: 1.4, dir: 1, speed: 4, seconds: 0.25, spin: 2, slide: 0.8, theta0: s * 0.25 * 4 / 1.4 });
    collect();
  }
  gp.settle(8);
  collect();
  let missed = 0;
  for (let k = 0; k < cover.length; k++) {
    if (cover[k]) continue;
    if (g.height[k] !== before.h[k] || g.grass[k] !== before.gr[k] || g.grassFlat[k] !== before.gf[k] || g.gravel[k] !== before.gv[k] || g.wetness[k] !== before.w[k]) missed++;
  }
  check('dirty rects cover every changed cell', missed === 0, missed);

  // 8. step-size independence
  const net = (sub, every) => {
    g.reset();
    gp.vcar({ path: 'circle', cx: -4.5, cz: -4.2, r: 2.3, dir: 1, speed: 8, seconds: 5, spin: 0.3, slide: 0.3, particles: false, sub, every });
    return g.volumeBalance().net;
  };
  const a = net(1, 1);
  const b = net(4, 1);
  const d = net(1, 2);
  check('step independence: 4 substeps within 10 %', Math.abs(b / a - 1) < 0.1, b / a);
  check('step independence: half-rate calls within 10 %', Math.abs(d / a - 1) < 0.1, d / a);

  // 9. a parked car only consolidates the soil under it (bounded dent, no bulldozed berms) and then stops changing
  g.reset();
  gp.vcar({ path: 'spin', ax: -4.0, az: -3.0, yaw: Math.PI / 2, speed: 0, seconds: 300, spin: 0, particles: false });
  const pk = gp.defStats(-4.4, -3.4, -3.6, -2.6);
  check('parked car: dent bounded (mm > -7)', pk.minMM > -7, pk.minMM);
  check('parked car: no berms (mm < 0.5)', pk.maxMM < 0.5, pk.maxMM);
  const v0 = g.version;
  gp.vcar({ path: 'spin', ax: -4.0, az: -3.0, yaw: Math.PI / 2, speed: 0, seconds: 1, spin: 0, particles: false, tick: false });
  check('parked car: ground settles (no version bumps)', g.version === v0, g.version - v0);
  g.reset();

  return { ok: checks.every((x) => x.ok), failed: checks.filter((x) => !x.ok).map((x) => x.name), checks };
})()
