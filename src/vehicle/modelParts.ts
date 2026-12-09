// Procedural part geometry of the RC truggy, merged into skinned batches per material. Every part is authored in
// the local frame of the bone that carries it (see modelRig.ts). Original design, no real brands.
// Owner: car-model.
import * as THREE from 'three';
import {
  SkinBatch, MIRROR_X, box, chain, circlePath, cyl, cylX, cylZ, hexPrism, knob, latheCrease,
  latheCreaseY, latheCreaseZ, mat, plate, plateXZ, roundPoly, tube, ball, type PartLook,
} from './modelGeometry';
import {
  ANTENNA, BALL_HI, BALL_LO, CarRig, FAN, PINION, RACK, SHOCK, SHOCK_ON_ARM, SHOCK_TOP, SPUR, STEER_ARM,
  STEERING_WHEEL, type CornerRig,
} from './modelRig';
import { buildGlass, buildShell, buildWing, stationAt, WING, type ShellData } from './modelShell';
import { ATLAS, SHELL_HOLES } from './modelTextures';

export const LOOK = {
  alu: { color: '#c3c8cf', rough: 0.34, metal: 1 },
  aluDark: { color: '#5a606b', rough: 0.4, metal: 1 },
  // machined / anodised plates have a satin finish: flat mirrors would throw hard sun glints off the env map
  tower: { color: '#4a4f5c', rough: 0.42, metal: 1 },
  purple: { color: '#6b3df2', rough: 0.32, metal: 0.88 },
  blue: { color: '#2b63ff', rough: 0.3, metal: 0.88 },
  blueDark: { color: '#1b3aa8', rough: 0.3, metal: 0.88 },
  orangeAno: { color: '#ff6619', rough: 0.3, metal: 0.85 },
  steel: { color: '#d3d7dd', rough: 0.3, metal: 1 },
  chrome: { color: '#f3f5f8', rough: 0.05, metal: 1 },
  blackSteel: { color: '#2b2e33', rough: 0.32, metal: 1 },
  plastic: { color: '#161719', rough: 0.55, metal: 0 },
  plasticSoft: { color: '#1d1e21', rough: 0.7, metal: 0 },
  plasticGrey: { color: '#3a3d43', rough: 0.5, metal: 0 },
  rubber: { color: '#0d0d0e', rough: 0.75, metal: 0 },
  rim: { color: '#eeeeea', rough: 0.4, metal: 0 },
  wireRed: { color: '#c8121a', rough: 0.35, metal: 0 },
  wireBlack: { color: '#121212', rough: 0.35, metal: 0 },
  wireBlue: { color: '#1846c9', rough: 0.35, metal: 0 },
  gold: { color: '#e2b34d', rough: 0.25, metal: 1 },
  batteryCase: { color: '#141518', rough: 0.3, metal: 0 },
  label: (r: readonly [number, number, number, number], rough = 0.4, metal = 0): PartLook => ({ color: '#ffffff', rough, metal, uvRect: r }),
} as const;

export interface CarParts {
  uber: SkinBatch;
  tyre: SkinBatch;
  shell: SkinBatch;
  glass: SkinBatch;
  led: SkinBatch;
  shellData: ShellData;
  /** headlight emitter positions (chassis frame) */
  headlights: THREE.Vector3[];
  tailLight: THREE.Vector3;
  /** chassis-frame points used for the cockpit and hood cameras */
  cockpitEye: THREE.Vector3;
  hoodEye: THREE.Vector3;
}

const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

/** shell surface height at (z, |x|) (top surface; NaN outside) */
export function shellY(z: number, x: number): number {
  const st = stationAt(z, 241);
  const half = 120;
  const ax = Math.abs(x);
  for (let k = half; k < st.x.length - 1; k++) {
    if (st.x[k + 1] >= ax) {
      const f = (ax - st.x[k]) / Math.max(st.x[k + 1] - st.x[k], 1e-9);
      return st.y[k] + (st.y[k + 1] - st.y[k]) * f;
    }
  }
  return NaN;
}

export function buildCarParts(rig: CarRig): CarParts {
  const spec = rig.spec;
  const uber = new SkinBatch();
  // screws, gear teeth, knurls, ball studs...: visible up close but irrelevant for shadow silhouettes
  uber.autoMinor = 0.0075;
  const tyre = new SkinBatch();
  const shell = new SkinBatch();
  const glass = new SkinBatch();
  const led = new SkinBatch();
  const R0 = rig.bRoot;
  const PB = spec.body.bottomY; // plate bottom
  const PT = PB + 0.003; // plate top
  const wy0 = rig.wheelY(rig.corners[0], rig.staticCompression);

  // ---------------------------------------------------------------- chassis plate
  {
    const half: Array<[number, number]> = [
      [0.04, -0.213], [0.058, -0.2], [0.064, -0.152], [0.088, -0.116], [0.1, -0.07], [0.1, 0.064],
      [0.09, 0.11], [0.064, 0.148], [0.06, 0.2], [0.044, 0.215],
    ];
    const pts: Array<[number, number]> = [];
    for (const [x, z] of half) pts.push([x, -z]);
    for (let i = half.length - 1; i >= 0; i--) pts.push([-half[i][0], -half[i][1]]);
    const s = new THREE.Shape();
    roundPoly(s, pts, 0.008);
    for (const z of [-0.178, -0.118, 0.118, 0.18]) s.holes.push(circlePath(0, -z, 0.0075));
    for (const sx of [-1, 1]) {
      const h = new THREE.Path();
      roundPoly(h, [[sx * 0.083, 0.045], [sx * 0.09, 0.045], [sx * 0.09, -0.04], [sx * 0.083, -0.04]], 0.0034);
      s.holes.push(h);
      const h2 = new THREE.Path();
      roundPoly(h2, [[sx * 0.05, 0.16], [sx * 0.056, 0.16], [sx * 0.053, 0.135]], 0.002);
      s.holes.push(h2);
      const h3 = new THREE.Path();
      roundPoly(h3, [[sx * 0.05, -0.16], [sx * 0.053, -0.135], [sx * 0.056, -0.16]], 0.002);
      s.holes.push(h3);
    }
    uber.add(plateXZ(s, PB, 0.003, 0.0005, 8), R0, LOOK.alu);
    // countersunk screw heads on top of the plate (visual rhythm)
    const screw = cyl(0.0022, 0.0022, 0.0006, 10);
    for (const [x, z] of [[0.07, -0.1], [-0.07, -0.1], [0.075, 0.095], [-0.075, 0.095], [0.03, -0.19], [-0.03, -0.19], [0.03, 0.19], [-0.03, 0.19]]) {
      uber.add(screw, R0, LOOK.blackSteel, mat(x, PT, z));
    }
  }

  // ---------------------------------------------------------------- bulkheads, diffs, towers
  for (const sz of [-1, 1]) {
    const az = sz * spec.wheelbase / 2;
    uber.add(box(0.064, 0.04, 0.05, 0.005, 2), R0, LOOK.plastic, mat(0, PT + 0.02, az));
    uber.add(cylX(0.0195, 0.07, 24), R0, LOOK.plasticGrey, mat(0, -0.011, az));
    for (const sx of [-1, 1]) {
      // outdrive cups
      uber.add(latheCrease([[0, 0], [0, 0.0078], [0.011, 0.0078], [0.012, 0.0062], [0.012, 0]], 18), R0, LOOK.steel,
        sx > 0 ? mat(0.033, -0.011, az) : chain(mat(0.033, -0.011, az), MIRROR_X));
      // hinge pin blocks + pins
      for (const dz of [-0.038, 0.038]) {
        uber.add(box(0.014, 0.013, 0.009, 0.0015), R0, LOOK.purple, mat(sx * ARM_X, PT + 0.0065, az + dz));
        uber.add(cyl(0.0021, 0.0021, 0.0012, 8), R0, LOOK.blackSteel, mat(sx * ARM_X, PT + 0.013, az + dz));
      }
      uber.add(cylZ(0.0019, 0.085, 8), R0, LOOK.blackSteel, mat(sx * ARM_X, -0.026, az));
    }
    // diff cover screws
    for (const [x, y] of [[-0.022, 0.0], [0.022, 0.0], [-0.022, -0.026], [0.022, -0.026]]) {
      uber.add(cylZ(0.0022, 0.0015, 8), R0, LOOK.blackSteel, mat(x, y, az + sz * 0.0255));
    }

    // shock tower (4 mm 7075 plate)
    const tz = az - sz * 0.022;
    const half: Array<[number, number]> = [
      [0.03, 0.004], [0.044, 0.004], [0.086, 0.064], [0.092, 0.08], [0.084, 0.092], [0.063, 0.091], [0.036, 0.05],
    ];
    const pts: Array<[number, number]> = [];
    for (const p of half) pts.push(p);
    for (let i = half.length - 1; i >= 0; i--) pts.push([-half[i][0], half[i][1]]);
    const ts = new THREE.Shape();
    roundPoly(ts, pts, 0.004);
    for (const sx of [-1, 1]) {
      ts.holes.push(circlePath(sx * 0.024, 0.03, 0.0055));
      const h = new THREE.Path();
      roundPoly(h, [[sx * 0.054, 0.044], [sx * 0.07, 0.064], [sx * 0.06, 0.066]], 0.002);
      ts.holes.push(h);
    }
    ts.holes.push(circlePath(0, 0.024, 0.009));
    const tower = plate(ts, 0.0045, 0.0006, 6);
    tower.translate(0, PT + 0.037, tz - 0.00225);
    uber.add(tower, R0, LOOK.tower);
    // shock studs + link studs (through the tower)
    for (const sx of [-1, 1]) {
      const stop = v3(sx * SHOCK_TOP.x, SHOCK_TOP.y, az - sz * 0.008);
      uber.add(tube([v3(stop.x, stop.y, tz + sz * 0.004), v3(stop.x, stop.y, stop.z)], 0.0022, 2, 8), R0, LOOK.steel);
      uber.add(hexPrism(0.0055, 0.003), R0, LOOK.blue, chain(mat(0, 0, 0, Math.PI / 2), mat(stop.x, stop.y, tz + sz * 0.0055)));
      const lin = v3(sx * 0.046, 0.02, az - sz * 0.034);
      uber.add(tube([v3(lin.x, lin.y, tz - sz * 0.002), lin], 0.0021, 2, 8), R0, LOOK.steel);
      uber.add(hexPrism(0.0055, 0.003), R0, LOOK.blue, chain(mat(0, 0, 0, Math.PI / 2), mat(lin.x, lin.y, tz + sz * 0.003)));
      // tower screws into the bulkhead
      uber.add(cylZ(0.0024, 0.0016, 8), R0, LOOK.blackSteel, mat(sx * 0.03, PT + 0.044, tz - sz * 0.003));
    }
    // body post + front bumper brace / rear wing mount live in the bumper section
  }

  // ---------------------------------------------------------------- centre diff, spur, motor, shafts
  {
    uber.add(box(0.046, 0.042, 0.058, 0.005), R0, LOOK.plasticGrey, mat(0, PT + 0.021, 0));
    uber.add(box(0.05, 0.004, 0.07, 0.0015), R0, LOOK.aluDark, mat(0, PT + 0.043, 0));
    for (const [x, z] of [[-0.02, -0.03], [0.02, -0.03], [-0.02, 0.03], [0.02, 0.03]]) {
      uber.add(cyl(0.0024, 0.0024, 0.0016, 8), R0, LOOK.blackSteel, mat(x, PT + 0.045, z));
    }
    // spur gear (bone spur), axis z
    const spur = latheCreaseZ([[-0.0028, 0.006], [-0.0028, SPUR.r - 0.0012], [0.0028, SPUR.r - 0.0012], [0.0028, 0.006]], 48, 0.6);
    uber.add(spur, rig.bSpur, LOOK.plastic);
    uber.add(cylZ(0.0068, 0.0105, 20), rig.bSpur, LOOK.blue);
    const tooth = box(0.0017, 0.0026, 0.0056);
    for (let i = 0; i < 52; i++) {
      const a = (i / 52) * Math.PI * 2;
      uber.add(tooth, rig.bSpur, LOOK.plastic, mat(Math.cos(a) * (SPUR.r - 0.0004), Math.sin(a) * (SPUR.r - 0.0004), 0, 0, 0, a - Math.PI / 2));
    }
    // pinion (bone pinion)
    uber.add(cylZ(PINION.r - 0.0008, 0.0062, 16), rig.bPinion, LOOK.steel);
    for (let i = 0; i < 17; i++) {
      const a = (i / 17) * Math.PI * 2;
      uber.add(box(0.0014, 0.0018, 0.0062), rig.bPinion, LOOK.steel, mat(Math.cos(a) * (PINION.r - 0.0003), Math.sin(a) * (PINION.r - 0.0003), 0, 0, 0, a - Math.PI / 2));
    }
    // centre driveshafts
    for (const [z0, z1] of [[-0.03, -0.153], [0.037, 0.153]]) {
      uber.add(tube([v3(0, -0.008, z0), v3(0, -0.008, z1)], 0.0028, 2, 10), R0, LOOK.blackSteel);
      for (const z of [z0, z1]) uber.add(cylZ(0.0058, 0.009, 14), R0, LOOK.steel, mat(0, -0.008, z + Math.sign(z0 - z1) * 0.002 * (z === z0 ? 1 : -1)));
    }
    // motor: can along z at (PINION.x, PINION.y)
    const mx = PINION.x, my = PINION.y;
    const can = new THREE.CylinderGeometry(0.0182, 0.0182, 0.05, 40, 1, true);
    can.rotateX(Math.PI / 2);
    uber.add(can, R0, LOOK.label(ATLAS.motor, 0.32, 0.55), mat(mx, my, 0.071, 0, 0, Math.PI / 2));
    uber.add(latheCreaseZ([[0.0, 0.0], [0.0, 0.0175], [0.0015, 0.0186], [0.0055, 0.0186], [0.0055, 0.0182]], 40), R0, LOOK.aluDark, mat(mx, my, 0.04));
    uber.add(latheCreaseZ([[0.0, 0.0182], [0.0, 0.0186], [0.0065, 0.0186], [0.0085, 0.016], [0.0092, 0.0105], [0.0092, 0.0]], 40), R0, LOOK.alu, mat(mx, my, 0.096));
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + 0.2;
      uber.add(box(0.0042, 0.0016, 0.0012), R0, LOOK.plastic, mat(mx + Math.cos(a) * 0.0135, my + Math.sin(a) * 0.0135, 0.1045, 0, 0, a + Math.PI / 2));
    }
    uber.add(cylZ(0.0016, 0.012, 8), R0, LOOK.steel, mat(mx, my, 0.033));
    // motor mount: upright plate + foot
    const mm = new THREE.Shape();
    roundPoly(mm, [[mx - 0.024, PT], [mx + 0.024, PT], [mx + 0.024, my + 0.008], [mx + 0.014, my + 0.022], [mx - 0.014, my + 0.022], [mx - 0.024, my + 0.008]], 0.003);
    mm.holes.push(circlePath(mx, my, 0.007));
    const mmG = plate(mm, 0.004, 0.0005);
    mmG.translate(0, 0, 0.0365);
    uber.add(mmG, R0, LOOK.aluDark);
    uber.add(box(0.05, 0.006, 0.026, 0.0015), R0, LOOK.aluDark, mat(mx, PT + 0.003, 0.05));
    // solder tabs + motor wires to the ESC
    const tabs = [-0.006, 0, 0.006];
    const wireCols = [LOOK.wireBlack, LOOK.wireBlack, LOOK.wireBlack];
    tabs.forEach((dx, i) => {
      uber.add(box(0.0025, 0.004, 0.003), R0, LOOK.gold, mat(mx + dx, my + 0.012, 0.1048));
      uber.add(tube([v3(mx + dx, my + 0.0135, 0.105), v3(mx + dx * 1.4 + 0.012, my + 0.017, 0.103), v3(0.07 + dx * 0.6, 0.0, 0.05), v3(0.08 + dx, -0.016, 0.0125)], 0.0017, 20, 6), R0, wireCols[i]);
      uber.add(cylZ(0.0021, 0.006, 8), R0, [LOOK.wireBlue, LOOK.orangeAno, LOOK.blue][i], mat(mx + dx * 1.2 + 0.006, my + 0.016, 0.1035));
    });
  }

  // ---------------------------------------------------------------- electronics: battery, ESC + fan, radio box
  {
    // battery (left)
    const bx = -0.054, bz = -0.012, bh = 0.036;
    uber.add(box(0.046, bh, 0.138, 0.004), R0, LOOK.batteryCase, mat(bx, PT + bh / 2 + 0.001, bz));
    const lab = new THREE.PlaneGeometry(0.132, 0.04);
    lab.rotateX(-Math.PI / 2);
    lab.rotateY(Math.PI / 2);
    uber.add(lab, R0, LOOK.label(ATLAS.battery, 0.35), mat(bx, PT + bh + 0.0012, bz));
    const labS = new THREE.PlaneGeometry(0.132, 0.03);
    labS.rotateY(-Math.PI / 2);
    uber.add(labS, R0, LOOK.label(ATLAS.battery, 0.35), mat(bx - 0.0233, PT + bh / 2 + 0.001, bz));
    for (const z of [bz - 0.046, bz + 0.046]) {
      uber.add(box(0.054, 0.0028, 0.01, 0.001), R0, LOOK.blue, mat(bx, PT + bh + 0.0026, z));
      for (const sx of [-1, 1]) uber.add(box(0.0028, bh + 0.002, 0.01, 0.001), R0, LOOK.blue, mat(bx + sx * 0.0256, PT + bh / 2 + 0.002, z));
    }
    // battery leads (red/black) across to the ESC
    uber.add(tube([v3(bx + 0.012, PT + 0.03, bz - 0.07), v3(bx + 0.016, PT + 0.045, bz - 0.082), v3(-0.01, 0.014, -0.064), v3(0.03, 0.01, -0.042), v3(0.068, -0.012, -0.034)], 0.0021, 30, 8), R0, LOOK.wireRed);
    uber.add(tube([v3(bx + 0.002, PT + 0.03, bz - 0.07), v3(bx + 0.004, PT + 0.044, bz - 0.084), v3(-0.016, 0.011, -0.068), v3(0.03, 0.006, -0.046), v3(0.072, -0.014, -0.035)], 0.0021, 30, 8), R0, LOOK.wireBlack);
    uber.add(box(0.018, 0.01, 0.012, 0.002), R0, LOOK.plasticGrey, mat(bx + 0.008, PT + 0.032, bz - 0.076));

    // ESC (right) with heatsink + fan
    const ex = FAN.x, ez = FAN.z;
    uber.add(box(0.038, 0.021, 0.048, 0.003), R0, LOOK.plasticGrey, mat(ex, PT + 0.0115, ez));
    const escLab = new THREE.PlaneGeometry(0.044, 0.016);
    escLab.rotateY(Math.PI / 2);
    uber.add(escLab, R0, LOOK.label(ATLAS.esc, 0.4), mat(ex + 0.0192, PT + 0.012, ez));
    uber.add(box(0.036, 0.0025, 0.046, 0.0008), R0, LOOK.aluDark, mat(ex, PT + 0.0225, ez));
    for (let i = 0; i < 9; i++) {
      uber.add(box(0.0013, 0.004, 0.044), R0, LOOK.aluDark, mat(ex - 0.016 + i * 0.004, PT + 0.0255, ez));
    }
    // fan shroud (square frame with a round opening)
    const fs = new THREE.Shape();
    roundPoly(fs, [[-0.0165, -0.0165], [0.0165, -0.0165], [0.0165, 0.0165], [-0.0165, 0.0165]], 0.003);
    fs.holes.push(circlePath(0, 0, 0.0148));
    const shroud = plateXZ(fs, 0, 0.0075, 0.0005, 24);
    uber.add(shroud, R0, LOOK.plastic, mat(ex, FAN.y - 0.004, ez));
    for (const [dx, dz] of [[-0.013, -0.013], [0.013, -0.013], [-0.013, 0.013], [0.013, 0.013]]) {
      uber.add(cyl(0.0017, 0.0017, 0.001, 8), R0, LOOK.blackSteel, mat(ex + dx, FAN.y + 0.0035, ez + dz));
    }
    // fan rotor (bone fan): hub + 7 swept blades
    uber.add(cyl(0.0062, 0.0058, 0.005, 20), rig.bFan, LOOK.plastic, mat(0, -0.0025, 0));
    uber.add(cyl(0.004, 0.004, 0.0004, 16), rig.bFan, LOOK.orangeAno, mat(0, 0.0025, 0));
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2;
      uber.add(box(0.0082, 0.0006, 0.0052), rig.bFan, LOOK.plastic, chain(mat(0.0101, 0, 0, 0.55, 0.25, 0), mat(0, 0, 0, 0, a, 0)));
    }
    // grille bars over the fan
    for (const d of [-0.007, 0, 0.007]) {
      uber.add(box(0.0012, 0.0012, 0.03), R0, LOOK.plastic, mat(ex + d, FAN.y + 0.0038, ez));
    }
    // status LED on the ESC
    led.extraValue = 3;
    led.add(box(0.0024, 0.0012, 0.0024), R0, { color: '#30ff58', rough: 0.5, metal: 0 }, mat(ex + 0.012, PT + 0.0224, ez + 0.0205));
    led.extraValue = 0;
    // ESC power switch (small rocker on the outer side)
    uber.add(box(0.004, 0.008, 0.012, 0.0012), R0, LOOK.plastic, mat(ex + 0.0205, PT + 0.012, ez + 0.03));

    // radio box (steering servo + receiver), right front
    const rx = 0.05, rz = -0.075;
    uber.add(box(0.046, 0.032, 0.064, 0.004), R0, LOOK.plastic, mat(rx, PT + 0.017, rz));
    const lid = new THREE.PlaneGeometry(0.06, 0.04);
    lid.rotateX(-Math.PI / 2);
    lid.rotateY(Math.PI / 2);
    uber.add(lid, R0, LOOK.label(ATLAS.radio, 0.5), mat(rx, PT + 0.0332, rz));
    for (const [dx, dz] of [[-0.018, -0.026], [0.018, -0.026], [-0.018, 0.026], [0.018, 0.026]]) {
      uber.add(cyl(0.0019, 0.0019, 0.001, 8), R0, LOOK.blackSteel, mat(rx + dx, PT + 0.0332, rz + dz));
    }
    // antenna bracket + holder
    const ab = ANTENNA.base;
    uber.add(box(0.032, 0.004, 0.009, 0.0012), R0, LOOK.plastic, mat((rx + 0.02 + ab.x) / 2, ab.y - 0.006, ab.z));
    uber.add(cyl(0.0032, 0.0028, 0.012, 12), R0, LOOK.plastic, mat(ab.x, ab.y - 0.008, ab.z));
    // receiver LED (shows through the tinted windscreen at night)
    led.extraValue = 3;
    led.add(box(0.002, 0.001, 0.002), R0, { color: '#ff2a1a', rough: 0.5, metal: 0 }, mat(rx - 0.014, PT + 0.0336, rz + 0.022));
    led.extraValue = 0;
  }

  // ---------------------------------------------------------------- steering rack (front)
  {
    const fz = -spec.wheelbase / 2 + RACK.z;
    const y = wy0 + STEER_ARM.y;
    uber.add(box(2 * RACK.x + 0.006, 0.0045, 0.008, 0.0015), rig.bRack, LOOK.blue, mat(0, y - 0.004, fz));
    for (const sx of [-1, 1]) {
      uber.add(ball(0.0026, 8), rig.bRack, LOOK.steel, mat(sx * RACK.x, y, fz));
      uber.add(cyl(0.0018, 0.0018, 0.004, 8), rig.bRack, LOOK.steel, mat(sx * RACK.x, y - 0.004, fz));
    }
    // servo saver posts (static) the rack slides over
    uber.add(cyl(0.0042, 0.0042, y - 0.006 - PT, 14), R0, LOOK.blue, mat(0, PT, fz));
    uber.add(tube([v3(0.012, y - 0.004, fz), v3(0.03, y - 0.002, fz + 0.022), v3(0.04, PT + 0.02, -0.107)], 0.0016, 10, 6), R0, LOOK.steel);
  }

  // ---------------------------------------------------------------- per-corner suspension + wheels
  for (const c of rig.corners) buildCorner(c, rig, uber, tyre, wy0);

  // ---------------------------------------------------------------- bumpers, skid plates, nerf bars, wing mount
  {
    // front bumper bar (curved) + skid plate + light pods
    const fb = new THREE.Shape();
    const fpts: Array<[number, number]> = [];
    const n = 12;
    for (let i = 0; i <= n; i++) {
      const x = -0.074 + (0.148 * i) / n;
      fpts.push([x, -(-0.27 + 0.016 * (x / 0.074) ** 2)]);
    }
    for (let i = n; i >= 0; i--) {
      const x = -0.07 + (0.14 * i) / n;
      fpts.push([x, -(-0.256 + 0.012 * (x / 0.07) ** 2)]);
    }
    roundPoly(fb, fpts, 0.003);
    uber.add(plateXZ(fb, -0.031, 0.024, 0.002, 6), R0, LOOK.plastic);
    const skid = box(0.096, 0.004, 0.066, 0.0015);
    uber.add(skid, R0, LOOK.plastic, mat(0, -0.0352, -0.234, 0.2));
    // bumper brace + front body post
    uber.add(tube([v3(0, -0.012, -0.258), v3(0, 0.006, -0.236), v3(0, 0.016, -0.214)], 0.0035, 8, 8), R0, LOOK.plastic);
    // light pods
    for (const sx of [-1, 1]) {
      uber.add(box(0.017, 0.013, 0.012, 0.003), R0, LOOK.plastic, mat(sx * 0.048, -0.002, -0.268));
      uber.add(latheCreaseZ([[0, 0.0062], [0.0008, 0.0062], [0.0008, 0.0046], [0.0, 0.0046]], 20), R0, LOOK.chrome, mat(sx * 0.048, -0.002, -0.2745));
      led.extraValue = 0;
      led.add(latheCreaseZ([[-0.0016, 0.0], [-0.0012, 0.0043], [0.0, 0.0047], [0.0, 0.0]], 20), R0, { color: '#fff6e8', rough: 0.2, metal: 0 }, mat(sx * 0.048, -0.002, -0.2745));
    }
    // rear bumper + tail lights + reverse light
    const rb = new THREE.Shape();
    const rpts: Array<[number, number]> = [];
    for (let i = 0; i <= n; i++) {
      const x = -0.076 + (0.152 * i) / n;
      rpts.push([x, -(0.252 - 0.01 * (x / 0.076) ** 2)]);
    }
    for (let i = n; i >= 0; i--) {
      const x = -0.072 + (0.144 * i) / n;
      rpts.push([x, -(0.236 - 0.008 * (x / 0.072) ** 2)]);
    }
    roundPoly(rb, rpts, 0.003);
    uber.add(plateXZ(rb, -0.035, 0.022, 0.002, 6), R0, LOOK.plastic);
    uber.add(box(0.096, 0.004, 0.04, 0.0015), R0, LOOK.plastic, mat(0, -0.0365, 0.225, -0.15));
    // LED blocks sit in the curved back face of the bumper (embedded 1.5 mm, standing 4.5 mm proud, square to it)
    const rEdge = (x: number) => 0.252 - 0.01 * (x / 0.076) ** 2;
    const rTilt = (x: number) => Math.atan((2 * 0.01 * x) / 0.076 ** 2);
    for (const sx of [-1, 1]) {
      const x = sx * 0.052;
      led.extraValue = 1;
      led.add(box(0.016, 0.0065, 0.006, 0.0008), R0, { color: '#ff1a12', rough: 0.4, metal: 0 }, mat(x, -0.022, rEdge(x) + 0.0015, 0, rTilt(x), 0));
      // reverse lights: a pair of small white LEDs inboard of the tail lights
      const xr = sx * 0.029;
      led.extraValue = 2;
      led.add(box(0.009, 0.0055, 0.006, 0.0008), R0, { color: '#ffffff', rough: 0.4, metal: 0 }, mat(xr, -0.022, rEdge(xr) + 0.0015, 0, rTilt(xr), 0));
    }
    led.extraValue = 0;

    // wing mount struts (rear tower -> wing)
    for (const sx of [-1, 1]) {
      const ws = new THREE.Shape();
      // shape coords: (-z, y)
      roundPoly(ws, [[-0.15, 0.05], [-0.168, 0.05], [-0.238, WING.y0 + 0.0065], [-0.234, WING.y0 + 0.009], [-0.196, WING.y0 + 0.0005], [-0.15, 0.078]], 0.004);
      ws.holes.push(circlePath(-0.192, 0.108, 0.0055));
      const g = plate(ws, 0.003, 0.0004);
      g.rotateY(Math.PI / 2);
      g.translate(sx * 0.032 - 0.0015, 0, 0);
      uber.add(g, R0, LOOK.aluDark);
      uber.add(cylX(0.0028, 0.008, 10), R0, LOOK.blue, mat(sx * 0.032, WING.y0 + 0.004, 0.212));
    }
    uber.add(box(0.072, 0.005, 0.016, 0.0015), R0, LOOK.aluDark, mat(0, 0.0525, 0.159));

    // nerf bars
    for (const sx of [-1, 1]) {
      const nb = new THREE.Shape();
      const np: Array<[number, number]> = [[0.07, 0.125], [0.118, 0.118], [0.137, 0.094], [0.139, -0.086], [0.12, -0.108], [0.07, -0.112]];
      roundPoly(nb, np.map(([x, z]) => [sx * x, -z]), 0.008);
      for (const z of [0.06, -0.01, -0.07]) {
        const h = new THREE.Path();
        roundPoly(h, [[sx * 0.1, z + 0.02], [sx * 0.124, z + 0.016], [sx * 0.124, z - 0.016], [sx * 0.1, z - 0.02]].map(([x, zz]) => [x, -zz] as [number, number]), 0.004);
        nb.holes.push(h);
      }
      uber.add(plateXZ(nb, PB + 0.0005, 0.004, 0.0008, 6), R0, LOOK.plastic);
      uber.add(tube([v3(sx * 0.12, PB + 0.004, -0.118), v3(sx * 0.137, PB + 0.009, -0.09), v3(sx * 0.139, PB + 0.01, 0.0), v3(sx * 0.137, PB + 0.009, 0.08), v3(sx * 0.12, PB + 0.004, 0.11)], 0.0032, 24, 8), R0, LOOK.plastic);
    }
  }

  // ---------------------------------------------------------------- body posts + clips
  const clip = new THREE.TorusGeometry(0.0046, 0.00055, 6, 18, Math.PI * 1.55);
  const posts: Array<[number, number]> = [
    [SHELL_HOLES.postFront.x, SHELL_HOLES.postFront.z],
    [SHELL_HOLES.postRear.x, SHELL_HOLES.postRear.z],
    [-SHELL_HOLES.postRear.x, SHELL_HOLES.postRear.z],
  ];
  for (const [x, z] of posts) {
    const top = shellY(z, x);
    const y0 = z < 0 ? 0.014 : PT + 0.04;
    uber.add(cyl(0.0027, 0.0027, top + 0.009 - y0, 10), R0, LOOK.plasticSoft, mat(x, y0, z));
    uber.add(clip, R0, LOOK.steel, mat(x, top + 0.0046, z, 0, Math.PI / 2 + (z < 0 ? 0 : 0.4), Math.PI * 0.27));
  }
  if (posts.length) {
    // rear post brace on the rear tower
    uber.add(box(0.08, 0.006, 0.01, 0.002), R0, LOOK.plastic, mat(0, PT + 0.04, SHELL_HOLES.postRear.z));
    uber.add(box(0.012, 0.043, 0.008, 0.002), R0, LOOK.plastic, mat(0, PT + 0.0185, SHELL_HOLES.postRear.z));
  }

  // ---------------------------------------------------------------- antenna (bone chain)
  {
    const seg = cyl(0.00165, 0.00165, ANTENNA.segLen, 8, true);
    for (let k = 0; k < ANTENNA.segs; k++) uber.add(seg, rig.bAntenna[k], LOOK.plasticSoft);
    const tip = latheCreaseY([[0, 0], [0, 0.0028], [0.009, 0.0028], [0.0105, 0.0016], [0.0108, 0]], 12);
    uber.add(tip, rig.bAntenna[ANTENNA.segs], LOOK.orangeAno, mat(0, -0.002, 0));
    // grommet where it passes through the shell
    const gy = shellY(ANTENNA.base.z, ANTENNA.base.x);
    uber.add(latheCreaseY([[0, 0.0044], [0.0016, 0.0044], [0.0022, 0.0034], [0.0022, 0.0019], [0, 0.0019]], 14), rig.bBody, LOOK.rubber, mat(ANTENNA.base.x, gy - 0.0008, ANTENNA.base.z));
  }

  // ---------------------------------------------------------------- body shell, glass, wing
  const shellData = buildShell();
  shell.add(shellData.geometry, rig.bBody, null);
  shell.add(buildWing(), R0, null);
  glass.add(buildGlass(shellData), rig.bBody, null);

  buildInterior(rig, uber, led);

  // camera points. Cockpit: a scale driver leaning into the windscreen, eyes ~1.5 cm under its top edge: the roof and
  // the windscreen banner stay just above the frame, the cab sides only show in the lower corners, the cowl and the
  // gauges (moved to the base of the windscreen for this) sit along the bottom edge and the bonnet line (~20 deg
  // down) leaves the ground from ~0.45 m ahead of the nose in view. ~26 % of a 64 deg frame is car (was ~50 % from
  // 2 cm further back, under the roof). Bumper cam: just above the nose tip, high enough (~13 cm above the ground)
  // to look over the lawn instead of into the grass blades.
  const cockpitEye = v3(0, 0.1065, -0.044);
  const hoodEye = v3(0, 0.042, -0.254);

  return {
    uber, tyre, shell, glass, led, shellData,
    headlights: [v3(-0.048, -0.002, -0.279), v3(0.048, -0.002, -0.279)],
    tailLight: v3(0, -0.045, 0.33),
    cockpitEye, hoodEye,
  };
}

const ARM_X = 0.034;

/** half width of the shell interior at height y (first point down the right side below y), minus an inset */
function interiorHalfWidth(z: number, y: number, inset: number): number {
  const st = stationAt(z, 241);
  for (let k = 120; k < st.x.length; k++) {
    if (st.y[k] <= y) return Math.max(0, st.x[k] - inset);
  }
  return 0;
}

/** Scale cockpit: carbon dash following the cab's inner shape, two gauges, steering wheel (bone, turns). */
function buildInterior(rig: CarRig, uber: SkinBatch, led: SkinBatch): void {
  const B = rig.bBody;
  const z0 = -0.1132, z1 = -0.074;
  const yAt = (z: number) => 0.068 - ((z - z0) / (z1 - z0)) * 0.0035;
  const NZ = 10, NX = 12;
  const P: number[] = [], U: number[] = [], I: number[] = [];
  const cr = ATLAS.carbon;
  for (let j = 0; j <= NZ; j++) {
    const z = z0 + ((z1 - z0) * j) / NZ;
    const y = yAt(z);
    const hw = interiorHalfWidth(z, y, 0.0018);
    for (let i = 0; i <= NX; i++) {
      const x = -hw + (2 * hw * i) / NX;
      P.push(x, y, z);
      U.push(cr[0] + ((x + 0.07) / 0.14) * (cr[2] - cr[0]), cr[1] + ((z - z0) / 0.14) * 1.5 * (cr[3] - cr[1]));
    }
  }
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      const a = j * (NX + 1) + i, b = a + 1, c = a + NX + 1, d = c + 1;
      I.push(a, c, b, b, c, d);
    }
  }
  // fascia: vertical face at the back edge dropping 8 mm
  const base = P.length / 3;
  const yb = yAt(z1);
  const hwb = interiorHalfWidth(z1, yb, 0.0018);
  for (let i = 0; i <= NX; i++) {
    const x = -hwb + (2 * hwb * i) / NX;
    P.push(x, yb, z1, x, yb - 0.008, z1 + 0.0015);
    U.push(cr[0] + ((x + 0.07) / 0.14) * (cr[2] - cr[0]), cr[1], cr[0] + ((x + 0.07) / 0.14) * (cr[2] - cr[0]), cr[1] + 0.015);
  }
  for (let i = 0; i < NX; i++) {
    const a = base + i * 2, b = a + 1, c = a + 2, d = a + 3;
    I.push(a, b, c, c, b, d);
  }
  const dash = new THREE.BufferGeometry();
  dash.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  dash.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
  dash.setIndex(I);
  dash.computeVertexNormals();
  uber.add(dash, B, { color: '#ffffff', rough: 0.5, metal: 0.05, uvRect: [0, 0, 1, 1] });
  // gauge binnacle + dials, at the front of the dash (the base of the windscreen) where the driver's view (cockpit
  // eye) shows their upper halves along the bottom edge; tilted up towards the eye
  const g = ATLAS.gauge;
  const gz = -0.104;
  for (const x of [-0.016, 0.016]) {
    const m = mat(x, yAt(gz) + 0.0042, gz, -0.7);
    uber.add(cylZ(0.0058, 0.006, 18), B, LOOK.plastic, chain(mat(0, 0, -0.003), m));
    const face = new THREE.CircleGeometry(0.0049, 20);
    uber.add(face, B, { color: '#ffffff', rough: 0.25, metal: 0, uvRect: g }, chain(mat(0, 0, 0.0002), m));
    uber.add(latheCreaseZ([[0, 0.0052], [0.0008, 0.0052], [0.0008, 0.0058], [0, 0.0058]], 18), B, LOOK.alu, m);
    // backlight ring (glows with the headlights)
    led.extraValue = 4;
    led.add(new THREE.RingGeometry(0.0043, 0.0049, 24), B, { color: '#ff8a3a', rough: 0.5, metal: 0 }, chain(mat(0, 0, 0.0004), m));
    led.extraValue = 0;
  }
  // firewall: closes the gap between the dash front edge and the cowl (no peeking into the nose)
  {
    const zf = z0 - 0.0005;
    const yd = yAt(z0);
    const st = stationAt(zf, 241);
    const pts: Array<[number, number]> = [];
    for (let k = 0; k < st.x.length; k++) if (st.y[k] >= yd - 0.001) pts.push([st.x[k] * 0.97, yd + (st.y[k] - yd) * 0.96]);
    if (pts.length > 2) {
      const FP: number[] = [0, yd, zf];
      for (const [x, y] of pts) FP.push(x, y, zf);
      const FI: number[] = [];
      for (let k = 1; k < pts.length; k++) FI.push(0, k + 1, k);
      const fw = new THREE.BufferGeometry();
      fw.setAttribute('position', new THREE.Float32BufferAttribute(FP, 3));
      fw.setAttribute('uv', new THREE.Float32BufferAttribute(new Array((FP.length / 3) * 2).fill(0.03), 2));
      fw.setIndex(FI);
      fw.computeVertexNormals();
      uber.add(fw, B, { color: '#111214', rough: 0.8, metal: 0 });
    }
  }
  // steering wheel (bone): rim, three spokes, hub, column
  const sw = rig.bSteering;
  uber.add(new THREE.TorusGeometry(0.0098, 0.0013, 8, 28), sw, LOOK.plasticSoft);
  for (const a of [Math.PI / 2, Math.PI * 1.25, Math.PI * 1.75]) {
    uber.add(box(0.0095, 0.002, 0.0011, 0.0005), sw, LOOK.alu, mat(Math.cos(a) * 0.0049, Math.sin(a) * 0.0049, 0, 0, 0, a));
  }
  uber.add(cylZ(0.0034, 0.004, 16), sw, LOOK.plastic, mat(0, 0, -0.001));
  uber.add(cylZ(0.0022, 0.0008, 14), sw, LOOK.orangeAno, mat(0, 0, 0.0014));
  uber.add(cylZ(0.0017, 0.03, 8), sw, LOOK.blackSteel, mat(0, 0, -0.016));
  void STEERING_WHEEL;
}

/** One suspension corner: arm, link, C-hub, knuckle, shock body/shaft, CVD, tie rod, wheel + tyre. */
function buildCorner(c: CornerRig, rig: CarRig, uber: SkinBatch, tyre: SkinBatch, wy0: number): void {
  const sx = c.sx;
  // mirror helper: parts authored for the right side (+x outward) are mirrored for the left
  const M = (m?: THREE.Matrix4): THREE.Matrix4 => {
    const base = m ?? new THREE.Matrix4();
    return sx > 0 ? base : chain(base, MIRROR_X);
  };

  // ---- lower A-arm (bone arm; pivot at origin, extends to +x = armLen0)
  {
    const L = c.armLen0;
    const s = new THREE.Shape();
    const outline: Array<[number, number]> = [
      [-0.004, -0.032], [0.012, -0.032], [L - 0.012, -0.0078], [L + 0.004, -0.0055], [L + 0.004, 0.0055],
      [L - 0.012, 0.0078], [0.012, 0.032], [-0.004, 0.032],
    ];
    roundPoly(s, outline.map(([x, z]) => [x, -z]), 0.004);
    const hole = new THREE.Path();
    roundPoly(hole, [[0.024, -0.019], [0.092, -0.0058], [0.092, 0.0058], [0.024, 0.019]].map(([x, z]) => [x, -z] as [number, number]), 0.0035);
    s.holes.push(hole);
    uber.add(plateXZ(s, -0.0035, 0.0058, 0.0008, 6), c.bArm, LOOK.plastic, M());
    // hinge tube + outer boss
    uber.add(cylZ(0.0056, 0.066, 16), c.bArm, LOOK.plastic, M());
    uber.add(cylZ(0.0049, 0.012, 14), c.bArm, LOOK.plastic, M(mat(L, 0, 0)));
    uber.add(cylZ(0.0017, 0.026, 8), c.bArm, LOOK.blackSteel, M(mat(L, 0, 0)));
    // ribs along both legs
    for (const zs of [-1, 1]) {
      const a = new THREE.Vector3(0.012, 0.0028, zs * 0.0285);
      const b = new THREE.Vector3(L - 0.012, 0.0028, zs * 0.0075);
      uber.add(tube([a, b], 0.0018, 2, 6), c.bArm, LOOK.plastic, M());
    }
    // shock mount lugs + pin
    for (const dz of [-0.0052, 0.0052]) {
      uber.add(box(0.008, 0.0095, 0.0024, 0.0008), c.bArm, LOOK.plastic, M(mat(SHOCK_ON_ARM.x, SHOCK_ON_ARM.y - 0.003, c.shockLocalZ + dz)));
    }
    uber.add(cylZ(0.0016, 0.0145, 8), c.bArm, LOOK.steel, M(mat(SHOCK_ON_ARM.x, SHOCK_ON_ARM.y, c.shockLocalZ)));
  }

  // ---- upper camber link (bone link; from inner ball at origin along +x to linkLen0)
  {
    const L = c.linkLen0;
    const rodEnd = box(0.0085, 0.0075, 0.0058, 0.0018);
    uber.add(rodEnd, c.bLink, LOOK.plastic, M(mat(0.002, 0, 0)));
    uber.add(rodEnd, c.bLink, LOOK.plastic, M(mat(L - 0.002, 0, 0)));
    uber.add(ball(0.0031, 8), c.bLink, LOOK.steel, M());
    uber.add(ball(0.0031, 8), c.bLink, LOOK.steel, M(mat(L, 0, 0)));
    uber.add(cylX(0.0019, L - 0.014, 8), c.bLink, LOOK.steel, M(mat(L / 2, 0, 0)));
    uber.add(cylX(0.0031, 0.016, 6), c.bLink, LOOK.purple, M(mat(L / 2, 0, 0)));
  }

  // ---- C-hub / hub carrier (bone carrier; origin at the kingpin point, no steering)
  {
    const lo = BALL_LO, hi = BALL_HI;
    const lz = c.linkOuterLocal.z;
    if (c.front) {
      for (const dz of [-0.0105, 0.0105]) uber.add(box(0.012, 0.0085, 0.004, 0.001), c.bCarrier, LOOK.plastic, M(mat(0, lo, dz)));
      uber.add(box(0.006, hi - lo + 0.006, 0.014, 0.0015), c.bCarrier, LOOK.plastic, M(mat(-0.0085, (hi + lo) / 2, 0)));
      uber.add(box(0.012, 0.0065, 0.012, 0.0015), c.bCarrier, LOOK.plastic, M(mat(-0.003, 0.0165, 0)));
      uber.add(box(0.008, 0.0065, Math.abs(lz) + 0.006, 0.0015), c.bCarrier, LOOK.plastic, M(mat(-0.006, hi, lz / 2)));
      uber.add(cyl(0.0021, 0.0021, 0.03, 8), c.bCarrier, LOOK.steel, M(mat(0, -0.014, 0)));
    } else {
      uber.add(box(0.012, hi - lo + 0.008, 0.017, 0.002), c.bCarrier, LOOK.plastic, M(mat(-0.004, (hi + lo) / 2, 0)));
      uber.add(box(0.008, 0.0065, Math.abs(lz) + 0.006, 0.0015), c.bCarrier, LOOK.plastic, M(mat(-0.006, hi, lz / 2)));
      uber.add(box(0.014, 0.008, 0.012, 0.0015), c.bCarrier, LOOK.plastic, M(mat(0, lo, 0)));
    }
    uber.add(ball(0.003, 8), c.bCarrier, LOOK.steel, M(mat(-0.006, hi, lz)));
  }

  // ---- knuckle (bone knuckle; rotates with steer) + spindle
  {
    if (c.front) {
      uber.add(box(0.0105, 0.024, 0.016, 0.002), c.bKnuckle, LOOK.plastic, M(mat(0.001, 0.001, 0)));
      const sa = c.steerArmLocal;
      uber.add(box(0.006, 0.0055, Math.abs(sa.z) + 0.004, 0.0015), c.bKnuckle, LOOK.plastic, M(mat(sx * sa.x * 0.5, sa.y, sa.z * 0.5)));
      uber.add(ball(0.0027, 8), c.bKnuckle, LOOK.steel, M(mat(sx * sa.x, sa.y, sa.z)));
    } else {
      uber.add(box(0.008, 0.02, 0.014, 0.002), c.bKnuckle, LOOK.plastic, M(mat(0.004, 0, 0)));
    }
    uber.add(cylX(0.0092, 0.0075, 20), c.bKnuckle, LOOK.plastic, M(mat(0.008, 0, 0)));
    uber.add(cylX(0.0068, 0.0015, 18), c.bKnuckle, LOOK.steel, M(mat(0.0122, 0, 0)));
    uber.add(cylX(0.0027, 0.03, 10), c.bKnuckle, LOOK.steel, M(mat(0.021, 0, 0)));
  }

  // ---- shock body (bone shockBody; top eye at origin, axis -y)
  {
    uber.add(ball(0.0033, 8), c.bShockBody, LOOK.steel);
    uber.add(box(0.0095, 0.0095, 0.0062, 0.0025), c.bShockBody, LOOK.plastic, mat(0, -0.0012, 0));
    // cap
    uber.add(latheCreaseY([[-0.0148, 0], [-0.0148, 0.0095], [-0.0062, 0.0095], [-0.0048, 0.0082], [-0.0048, 0]], 18), c.bShockBody, LOOK.blue);
    // knurl rings on the cap
    for (const y of [-0.0125, -0.0095]) uber.add(latheCreaseY([[y - 0.0007, 0.0094], [y - 0.0007, 0.0099], [y + 0.0007, 0.0099], [y + 0.0007, 0.0094]], 18), c.bShockBody, LOOK.blueDark);
    // body
    uber.add(latheCreaseY([[-0.0645, 0], [-0.0645, 0.0087], [-0.0592, 0.0087], [-0.0585, 0.0082], [-0.0155, 0.0082], [-0.0148, 0.0087], [-0.0148, 0]], 18), c.bShockBody, LOOK.blue);
    // threaded section hint + preload collar (orange accent)
    uber.add(latheCreaseY([[-SHOCK.collarBottom, 0.0084], [-SHOCK.collarBottom, 0.0118], [-SHOCK.collarBottom + 0.0045, 0.0118], [-SHOCK.collarBottom + 0.0045, 0.0084]], 18), c.bShockBody, LOOK.orangeAno);
    for (let i = 0; i < 6; i++) {
      const y = -0.025 - i * 0.0022;
      uber.add(latheCreaseY([[y - 0.0005, 0.0082], [y - 0.0005, 0.00845], [y + 0.0005, 0.00845], [y + 0.0005, 0.0082]], 20), c.bShockBody, LOOK.blueDark);
    }
    // bottom seal cap
    uber.add(latheCreaseY([[-0.0662, 0], [-0.0662, 0.0074], [-0.0645, 0.0089], [-0.06, 0.0089], [-0.06, 0]], 18), c.bShockBody, LOOK.aluDark);
  }

  // ---- shock shaft + rod end + spring cup (bone shockShaft; lower eye at origin, axis +y)
  {
    uber.add(ball(0.0033, 8), c.bShockShaft, LOOK.steel);
    uber.add(box(0.0095, 0.0095, 0.0062, 0.0025), c.bShockShaft, LOOK.plastic, mat(0, 0.0012, 0));
    uber.add(cyl(0.0046, 0.0042, 0.006, 14), c.bShockShaft, LOOK.plastic, mat(0, 0.0045, 0));
    uber.add(latheCreaseY([[0.0094, 0], [0.0094, 0.0123], [0.0112, 0.0123], [SHOCK.cupTop, 0.0106], [SHOCK.cupTop, 0]], 18), c.bShockShaft, LOOK.blue);
    uber.add(cyl(0.00185, 0.00185, 0.063, 12, true), c.bShockShaft, LOOK.chrome, mat(0, SHOCK.cupTop, 0));
  }

  // ---- CVD (bone cvd; from the diff outdrive at origin along +x to cvdLen0)
  {
    const L = c.cvdLen0;
    uber.add(latheCrease([[0.0, 0], [0.0, 0.0068], [0.012, 0.0068], [0.0135, 0.0052], [0.0135, 0]], 18), c.bCvd, LOOK.steel, M());
    // boots
    const boot: Array<[number, number]> = [[0.012, 0.0062]];
    for (let i = 1; i <= 6; i++) boot.push([0.012 + i * 0.0026, (i % 2 ? 0.0056 : 0.0047) - i * 0.0002]);
    boot.push([0.0295, 0.0031]);
    uber.add(latheCrease(boot, 16, 1.2), c.bCvd, LOOK.rubber, M());
    uber.add(cylX(0.0026, L - 0.04, 10), c.bCvd, LOOK.blackSteel, M(mat(L / 2, 0, 0)));
    const boot2 = boot.map(([x, r]) => [L - x, r] as [number, number]).reverse();
    uber.add(latheCrease(boot2, 16, 1.2), c.bCvd, LOOK.rubber, M());
  }

  // ---- tie rod (front; bone tie; inner ball at origin along +x to tieLen0)
  if (c.bTie >= 0) {
    const L = c.tieLen0;
    const re = box(0.007, 0.006, 0.0055, 0.0015);
    uber.add(re, c.bTie, LOOK.plastic, M(mat(0.0015, 0, 0)));
    uber.add(re, c.bTie, LOOK.plastic, M(mat(L - 0.0015, 0, 0)));
    uber.add(cylX(0.0016, L - 0.01, 8), c.bTie, LOOK.steel, M(mat(L / 2, 0, 0)));
    uber.add(cylX(0.0026, 0.01, 6), c.bTie, LOOK.purple, M(mat(L / 2, 0, 0)));
  }

  // ---- wheel: rim, hex, nut (uber) + tyre (tyre batch). Bone spin, origin = wheel centre, axis x.
  buildWheel(c.bSpin, sx, uber, tyre);
  void wy0;
}

/** Rim radius at the bead seat; tyre carcass and knob layout. */
const RIM_R = 0.0455;

function buildWheel(bone: number, sx: number, uber: SkinBatch, tyre: SkinBatch): void {
  const M = (m?: THREE.Matrix4): THREE.Matrix4 => {
    const base = m ?? new THREE.Matrix4();
    return sx > 0 ? base : chain(base, MIRROR_X);
  };
  // rim (closed lathe loop): outer face is +x
  const rim: Array<[number, number]> = [
    [-0.0265, 0.0402], [-0.0298, 0.0428], [-0.0312, 0.0472], [-0.0292, 0.0486], [-0.0276, RIM_R],
    [0.0276, RIM_R], [0.0292, 0.0486], [0.0312, 0.0472], [0.0302, 0.0428], [0.0268, 0.0402],
    [0.0215, 0.0372], [0.0138, 0.0272], [0.0112, 0.0175], [0.0112, 0.0118], [0.009, 0.0092],
    [0.0045, 0.0092], [0.0045, 0.0128], [0.0072, 0.03], [0.0142, 0.0375], [0.018, 0.0395],
  ];
  const rimG = latheCrease(rim, 40, 0.5, undefined, true);
  {
    // baked cavity shading: the dish darkens towards the hub and inside the barrel (no AO pass reaches in there)
    const p = rimG.getAttribute('position') as THREE.BufferAttribute;
    const tint = new Float32Array(p.count * 3);
    const ss = (a: number, b: number, x: number) => {
      const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
      return t * t * (3 - 2 * t);
    };
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), r = Math.hypot(p.getY(i), p.getZ(i));
      const k = (0.66 + 0.34 * ss(0.011, 0.041, r)) * (0.78 + 0.22 * ss(0.004, 0.028, x));
      tint[i * 3] = tint[i * 3 + 1] = tint[i * 3 + 2] = k;
    }
    rimG.setAttribute('color', new THREE.BufferAttribute(tint, 3));
  }
  uber.add(rimG, bone, LOOK.rim, M());
  // dish spokes (raised ribs)
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    uber.add(box(0.0038, 0.022, 0.0042), bone, LOOK.rim, M(chain(mat(0.0166, 0.0262, 0, 0, 0, -0.5), mat(0, 0, 0, a))));
  }
  // hex hub (behind the dish) + flange nut + axle tip
  const hx = hexPrism(0.017, 0.0062);
  uber.add(hx, bone, LOOK.blue, M(chain(mat(0, 0, 0, 0, 0, -Math.PI / 2), mat(0.0025, 0, 0))));
  uber.add(latheCrease([[0.0108, 0.0], [0.0108, 0.0104], [0.0124, 0.0104], [0.0128, 0.0088], [0.0128, 0]], 24), bone, LOOK.blue, M());
  uber.add(hexPrism(0.0118, 0.0062), bone, LOOK.blue, M(chain(mat(0, 0, 0, 0, 0, -Math.PI / 2), mat(0.0126, 0, 0))));
  uber.add(latheCrease([[0.0186, 0], [0.0186, 0.0046], [0.0196, 0.0038], [0.0196, 0]], 16), bone, LOOK.blueDark, M());
  uber.add(cylX(0.0024, 0.004, 10), bone, LOOK.steel, M(mat(0.0205, 0, 0)));
  // valve-less bead-lock screws on the outer flange
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    uber.add(cylX(0.0012, 0.0012, 6), bone, LOOK.blackSteel, M(mat(0.0312, Math.cos(a) * 0.0449, Math.sin(a) * 0.0449)));
  }

  // tyre carcass (open lathe, bead to bead over the tread). v maps the outer sidewall to the lettering band.
  const carcass: Array<[number, number]> = [
    [-0.0272, RIM_R - 0.0004], [-0.0312, 0.0512], [-0.0334, 0.0572], [-0.0328, 0.0612], [-0.0296, 0.0645],
    [-0.0248, 0.0659], [-0.012, 0.0664], [0, 0.0665], [0.012, 0.0664], [0.0248, 0.0659], [0.0296, 0.0645],
    [0.0328, 0.0612], [0.0334, 0.0572], [0.0312, 0.0512], [0.0272, RIM_R - 0.0004],
  ];
  const vv = carcass.map((_, i) => (i < 11 ? 0.05 : 0.18 + ((i - 11) / 3) * 0.78));
  const tg = latheCrease(carcass, 68, 0.7, vv);
  if (sx < 0) {
    // the mirror would print the sidewall lettering backwards on the left wheels: run u the other way round
    const uv = tg.getAttribute('uv') as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) uv.setX(i, 1 - uv.getX(i));
  }
  tyre.add(tg, bone, null, M());
  // knobs: 4 staggered centre rows + 2 shoulder rows (not drawn into shadow maps: the carcass is enough there)
  tyre.minor = true;
  const N = 34;
  const kn = knob(0.0084, 0.0086, 0.0058, 0.8, 0.0011);
  const rows = [-0.0198, -0.0066, 0.0066, 0.0198];
  for (let r = 0; r < rows.length; r++) {
    for (let i = 0; i < N; i++) {
      const a = ((i + (r % 2) * 0.5) / N) * Math.PI * 2;
      // knob local: x axial, y radial, z circumferential -> rotate about x by a
      tyre.add(kn, bone, null, M(chain(mat(rows[r], 0.0661, 0), mat(0, 0, 0, a))));
    }
  }
  const sk = knob(0.0068, 0.0078, 0.0048, 0.8, 0.001);
  for (const side of [-1, 1]) {
    for (let i = 0; i < N; i++) {
      const a = ((i + 0.25 + (side > 0 ? 0.5 : 0)) / N) * Math.PI * 2;
      // shoulder: tilt outward around the circumferential axis (z)
      tyre.add(sk, bone, null, M(chain(chain(mat(0, 0, 0, 0, 0, -side * 0.75), mat(side * 0.0302, 0.0628, 0)), mat(0, 0, 0, a))));
    }
  }
  tyre.minor = false;
}

// keep tree-shakers / linters quiet about helpers used conditionally
export const _unused = { latheCreaseZ };
