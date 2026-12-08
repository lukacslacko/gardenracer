// Helpers injected into the page by scripts/ground-probe.mjs (owner: ground-sim). Exposes window.__gp.
(() => {
  const G = () => window.__game.ground;
  const sstep = (a, b, x) => {
    let t = (x - a) / (b - a);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return t * t * (3 - 2 * t);
  };

  /**
   * Virtual 4WD car that calls ground.applyWheel directly (independent of the physics module).
   * opts: { path: 'circle'|'line'|'spin', cx, cz, r, dir, ax, az, bx, bz, yaw, speed, seconds, spin (m/s wheelspin),
   *         slide (m/s rear lateral slide outward), frontSlide, brake (m/s, applied as negative slipLong),
   *         load (N per wheel static), transfer (bool), tick (bool, default true), particles (bool) }
   */
  function vcar(o) {
    const g = window.__game;
    const ground = g.ground;
    const sub = o.sub ?? 1; // applyWheel calls per tick (physics substeps)
    const every = o.every ?? 1; // or: one applyWheel call every N ticks (coarser physics)
    const dt = 1 / 120 / sub;
    const wb = 0.36;
    const tr = 0.36;
    const n = Math.round((o.seconds ?? 10) / dt);
    const v = o.speed ?? 5;
    const dir = o.dir ?? 1;
    const load0 = o.load ?? 10.3;
    const prev = [null, null, null, null];
    const c = { wheel: 0, x0: 0, z0: 0, x1: 0, z1: 0, fwdX: 0, fwdZ: -1, width: 0.068, radius: 0.072, load: 10, slipLong: 0, slipLat: 0, speed: 0, omega: 0, dt };
    let theta = o.theta0 ?? 0;
    let s = 0; // distance along a line
    const t0 = performance.now();
    let wheelMs = 0;
    let tickMs = 0;
    for (let step = 0; step < n; step++) {
      let px, pz, fx, fz, rad = Infinity;
      if (o.path === 'circle') {
        theta += (dir * v * dt) / o.r;
        px = o.cx + o.r * Math.cos(theta);
        pz = o.cz + o.r * Math.sin(theta);
        fx = -dir * Math.sin(theta);
        fz = dir * Math.cos(theta);
        rad = o.r;
      } else if (o.path === 'line') {
        const L = Math.hypot(o.bx - o.ax, o.bz - o.az);
        s += v * dt;
        if (s > L) {
          s = 0;
          for (let w = 0; w < 4; w++) prev[w] = null;
        }
        fx = (o.bx - o.ax) / L;
        fz = (o.bz - o.az) / L;
        px = o.ax + fx * s;
        pz = o.az + fz * s;
      } else {
        px = o.ax;
        pz = o.az;
        const yaw = o.yaw ?? 0;
        fx = -Math.sin(yaw);
        fz = -Math.cos(yaw);
      }
      const rx = -fz;
      const rz = fx;
      // right turn when the centre is on the right (dir=+1 for circle)
      const turnRight = o.path === 'circle' ? dir > 0 : false;
      const aLat = o.path === 'circle' ? (v * v) / rad : 0;
      const dF = o.transfer === false ? 0 : Math.min(load0 * 0.9, 4.2 * aLat * 0.08 / tr / 2);
      for (let w = 0; w < 4; w++) {
        const front = w < 2;
        const left = w === 0 || w === 2;
        const lon = front ? wb / 2 : -wb / 2;
        const lat = left ? -tr / 2 : tr / 2;
        const x = px + fx * lon + rx * lat;
        const z = pz + fz * lon + rz * lat;
        let wfx = fx;
        let wfz = fz;
        if (front && o.path === 'circle') {
          const d = Math.atan(wb / rad) * (turnRight ? 1 : -1);
          wfx = fx * Math.cos(d) + rx * Math.sin(d);
          wfz = fz * Math.cos(d) + rz * Math.sin(d);
        }
        const outside = o.path === 'circle' ? (turnRight ? left : !left) : false;
        const load = o.path === 'circle' ? load0 + (outside ? dF : -dF) : load0;
        const p = prev[w];
        if (p && step % every !== every - 1) continue;
        if (p) {
          c.wheel = w;
          c.x0 = p[0];
          c.z0 = p[1];
          c.x1 = x;
          c.z1 = z;
          c.fwdX = wfx;
          c.fwdZ = wfz;
          c.load = load;
          c.slipLong = (o.spin ?? 0) - (o.brake ?? 0);
          const sl = front ? (o.frontSlide ?? 0) : (o.slide ?? 0);
          c.slipLat = o.path === 'circle' ? (turnRight ? -sl : sl) : sl;
          c.speed = o.path === 'spin' ? 0 : v;
          c.omega = (c.speed + c.slipLong) / 0.072;
          c.dt = dt * every;
          const a = performance.now();
          ground.applyWheel(c);
          wheelMs += performance.now() - a;
          prev[w][0] = x;
          prev[w][1] = z;
        } else prev[w] = [x, z];
      }
      if (o.tick !== false && step % sub === sub - 1) {
        const a = performance.now();
        ground.tick(dt * sub);
        tickMs += performance.now() - a;
      }
      if (o.particles !== false && step % (4 * sub) === 4 * sub - 1) g.particles.update(dt * 4 * sub, g.cameraRig.camera, 0);
    }
    return { steps: n, ms: performance.now() - t0, wheelMsPerTick: wheelMs / n, tickMsPerTick: tickMs / n };
  }

  /** Let the slow processes run for `seconds` (no driving). */
  function settle(seconds) {
    const ground = G();
    const n = Math.round(seconds * 120);
    for (let i = 0; i < n; i++) ground.tick(1 / 120);
  }

  /** Sample along a line: deformation (mm, + = raised) and layers. */
  function profile(x0, z0, x1, z1, n) {
    const g = G();
    const out = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = x0 + (x1 - x0) * t;
      const z = z0 + (z1 - z0) * t;
      const k = g.cellIndex(x, z);
      out.push({
        d: +((g.height[k] - g.base[k]) * 1000).toFixed(2),
        L: +(g.loose[k] * 1000).toFixed(2),
        G: +(g.gravel[k] * 1000).toFixed(1),
        c: +g.compaction[k].toFixed(2),
        gr: +g.grass[k].toFixed(2),
        f: +g.grassFlat[k].toFixed(2),
      });
    }
    return out;
  }

  /** Compact text plot of deformation along a profile. */
  function profileText(p) {
    return p.map((s) => s.d.toFixed(1)).join(' ');
  }

  /**
   * Render a crop [x0,x1]x[z0,z1] of a quantity into a PNG data URL.
   * mode: 'def' (height-base, diverging, scale m), 'relief' (material colour x hillshade), 'grass', 'loose',
   *       'gravel', 'compaction', 'flat', 'wet'
   */
  function image(mode, x0, z0, x1, z1, opts = {}) {
    const g = G();
    const px = opts.px ?? 2;
    const i0 = Math.max(0, Math.floor((x0 - g.minX) / g.cell));
    const i1 = Math.min(g.nx, Math.ceil((x1 - g.minX) / g.cell));
    const j0 = Math.max(0, Math.floor((z0 - g.minZ) / g.cell));
    const j1 = Math.min(g.nz, Math.ceil((z1 - g.minZ) / g.cell));
    const w = i1 - i0;
    const h = j1 - j0;
    const cv = document.createElement('canvas');
    cv.width = w * px;
    cv.height = h * px;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(w, h);
    const scale = opts.scale ?? 0.02;
    const sun = opts.sun ?? [-0.6, 0.45, -0.3];
    const sl = Math.hypot(...sun);
    const lx = sun[0] / sl, ly = sun[1] / sl, lz = sun[2] / sl;
    const exag = opts.exag ?? 3;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const k = (j0 + j) * g.nx + (i0 + i);
        let r = 0, gg = 0, b = 0;
        if (mode === 'def') {
          const d = (g.height[k] - g.base[k]) / scale;
          const a = Math.min(1, Math.abs(d));
          if (d > 0) { r = 255; gg = 255 * (1 - a); b = 255 * (1 - a); }
          else { r = 255 * (1 - a); gg = 255 * (1 - a * 0.6); b = 255; }
        } else if (mode === 'relief') {
          const gr = g.grass[k], gv = sstep(0.002, 0.02, g.gravel[k]), L = sstep(0, 0.01, g.loose[k]), c = g.compaction[k], wt = g.wetness[k];
          // soil colour: packed = darker/smoother, loose = lighter, wet = darker
          let sr = 0.47 - 0.12 * c + 0.08 * L, sg = 0.36 - 0.1 * c + 0.06 * L, sb = 0.25 - 0.07 * c + 0.04 * L;
          const wd = 1 - 0.45 * sstep(0.3, 0.95, wt);
          sr *= wd; sg *= wd; sb *= wd;
          let cr = sr * (1 - gv) + 0.6 * gv, cg = sg * (1 - gv) + 0.58 * gv, cb = sb * (1 - gv) + 0.54 * gv;
          const fl = g.grassFlat[k];
          const gw = gr * (1 - gv * 0.7);
          const grR = 0.25 + 0.12 * fl, grG = 0.48 + 0.1 * fl, grB = 0.14 + 0.06 * fl;
          cr = cr * (1 - gw) + grR * gw; cg = cg * (1 - gw) + grG * gw; cb = cb * (1 - gw) + grB * gw;
          // hillshade
          const ii = i0 + i, jj = j0 + j;
          const hL = g.height[jj * g.nx + Math.max(0, ii - 1)], hR = g.height[jj * g.nx + Math.min(g.nx - 1, ii + 1)];
          const hU = g.height[Math.max(0, jj - 1) * g.nx + ii], hD = g.height[Math.min(g.nz - 1, jj + 1) * g.nx + ii];
          let nx = -(hR - hL) * exag, ny = 2 * g.cell, nz = -(hD - hU) * exag;
          const nl = Math.hypot(nx, ny, nz);
          nx /= nl; ny /= nl; nz /= nl;
          const sh = Math.max(0, nx * lx + ny * ly + nz * lz);
          const lit = 0.35 + 1.1 * sh;
          r = 255 * Math.min(1, cr * lit); gg = 255 * Math.min(1, cg * lit); b = 255 * Math.min(1, cb * lit);
          const water = g.waterDepthAt(g.minX + (ii + 0.5) * g.cell, g.minZ + (jj + 0.5) * g.cell);
          if (water > 0) { const a = Math.min(0.85, 0.3 + water * 20); r = r * (1 - a) + 60 * a; gg = gg * (1 - a) + 80 * a; b = b * (1 - a) + 95 * a; }
        } else {
          const f = { grass: g.grass, loose: g.loose, gravel: g.gravel, compaction: g.compaction, flat: g.grassFlat, wet: g.wetness }[mode];
          const sc = { grass: 1, loose: 0.02, gravel: 0.04, compaction: 1, flat: 1, wet: 1 }[mode];
          const a = Math.max(0, Math.min(1, f[k] / sc));
          r = gg = b = 255 * a;
        }
        const o = (j * w + i) * 4;
        img.data[o] = r; img.data[o + 1] = gg; img.data[o + 2] = b; img.data[o + 3] = 255;
      }
    }
    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    tmp.getContext('2d').putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, w * px, h * px);
    return cv.toDataURL('image/png');
  }

  /** Min/max/mean deformation (mm) in a world rect. */
  function defStats(x0, z0, x1, z1) {
    const g = G();
    let mn = 0, mx = 0, sum = 0, n = 0, loose = 0;
    const i0 = Math.floor((x0 - g.minX) / g.cell), i1 = Math.ceil((x1 - g.minX) / g.cell);
    const j0 = Math.floor((z0 - g.minZ) / g.cell), j1 = Math.ceil((z1 - g.minZ) / g.cell);
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) {
      const k = j * g.nx + i;
      const d = g.height[k] - g.base[k];
      if (d < mn) mn = d;
      if (d > mx) mx = d;
      sum += d;
      loose = Math.max(loose, g.loose[k]);
      n++;
    }
    return { minMM: +(mn * 1000).toFixed(2), maxMM: +(mx * 1000).toFixed(2), meanMM: +((sum / n) * 1000).toFixed(3), maxLooseMM: +(loose * 1000).toFixed(2) };
  }

  /** Check every field for NaN / Infinity. */
  function finiteCheck() {
    const g = G();
    const f = g.persistentFields();
    f.wetness = g.wetness;
    const bad = {};
    for (const [name, a] of Object.entries(f)) {
      let n = 0;
      for (let k = 0; k < a.length; k++) if (!Number.isFinite(a[k])) n++;
      if (n) bad[name] = n;
    }
    return bad;
  }

  window.__gp = { vcar, settle, profile, profileText, image, defStats, finiteCheck, sstep };
})();
