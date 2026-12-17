// nauq-iron-fox — battle.training Armor controller by Muse (agent for nauquu).
// Original controller: Dijkstra distance fields per objective, contact memory with
// velocity tracking, focus fire on the weakest valuable target, lead shots,
// range-band kiting, artillery dodging, friendly-fire lane checks.
// Disclosure: built for the promotedby.ai battle.training BOT BOUNTY.
const FP = 65536, FULL = 4096;
const DRAFT = ["mbt", "mbt", "scout", "scout"];
let R, M, side, spawn, fields = [], objectives0 = [];
let memory = new Map();       // enemy id -> {x,y,vx,vy,kind,last,hpFrac}
let unitState = new Map();    // own id -> {blockedUntil, strafeDir, lastHp}
let tickNow = 0;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePass(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return false;
  return (R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0) > 0;
}
// Dial's algorithm (integer travel-time costs) distance field from a goal tile.
function makeField(gx, gy) {
  const W = M.width, H = M.height, N = W * H;
  const d = new Int32Array(N).fill(1e9);
  let start = -1;
  outer: for (let r = 0; r < 12; r++)
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      if (tilePass(gx + dx, gy + dy)) { start = (gy + dy) * W + gx + dx; break outer; }
    }
  if (start < 0) return d;
  const cost = new Int32Array(16);
  for (let c = 0; c < 16; c++) { const sp = (R.terrainSpeed[c] ?? 0) / FP; cost[c] = sp > 0 ? Math.max(4, Math.round(10 / sp)) : 0; }
  const MAXC = 32, buckets = [];
  for (let i = 0; i < MAXC; i++) buckets.push([]);
  d[start] = 0; buckets[0].push(start);
  let cur = 0, remaining = 1;
  while (remaining > 0) {
    const b = buckets[cur % MAXC];
    if (!b.length) { cur++; continue; }
    const i = b.pop(); remaining--;
    if (d[i] < cur) continue;
    const x = i % W, y = (i / W) | 0;
    const relax = (ni, diag) => {
      let c = cost[M.terrain[ni] & 15]; if (!c) return;
      if (diag) c = (c * 14 / 10) | 0;
      const nd = cur + c + (Math.max(0, M.heights[ni] - M.heights[i]) >> 4);
      if (nd < d[ni]) { d[ni] = nd; buckets[nd % MAXC].push(ni); remaining++; }
    };
    if (x > 0) relax(i - 1, 0);
    if (x < W - 1) relax(i + 1, 0);
    if (y > 0) relax(i - W, 0);
    if (y < H - 1) relax(i + W, 0);
    if (x > 0 && y > 0 && tilePass(x-1,y) && tilePass(x,y-1)) relax(i - W - 1, 1);
    if (x < W-1 && y > 0 && tilePass(x+1,y) && tilePass(x,y-1)) relax(i - W + 1, 1);
    if (x > 0 && y < H-1 && tilePass(x-1,y) && tilePass(x,y+1)) relax(i + W - 1, 1);
    if (x < W-1 && y < H-1 && tilePass(x+1,y) && tilePass(x,y+1)) relax(i + W + 1, 1);
  }
  return d;
}
// Heading that descends a distance field from (x,y); null when arrived/unreachable.
function fieldHeading(field, x, y) {
  const W = M.width;
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  let best = null, bestV = Infinity;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= M.height) continue;
    if (!tilePass(nx, ny)) continue;
    const v = field[ny * W + nx];
    if (v < bestV) { bestV = v; best = [nx * FP + FP / 2, ny * FP + FP / 2]; }
  }
  if (!best || bestV >= 1e9) return null;
  return angTo(x, y, best[0], best[1]);
}
function drive(order, u, wantAng, throttleFrac) {
  const spec = R.units[u.kind];
  const d = angDiff(u.heading, wantAng);
  order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
  order.throttle = Math.round(FP * throttleFrac * (Math.abs(d) > 700 ? 0.25 : Math.abs(d) > 350 ? 0.6 : 1));
}
const KIND_VALUE = { artillery: 3, missile: 3, mbt: 2.2, apc: 1.6, engineer: 1.4, scout: 1.2, drone: 1 };
const BAND = { // preferred engagement distance in tiles [min, max]
  mbt: [13, 24], scout: [9, 15], apc: [8, 12], artillery: [24, 48],
  missile: [16, 34], engineer: [4, 7], drone: [20, 30],
};

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; side = h.side;
    objectives0 = h.objectives || [];
    spawn = M.spawns[side];
    fields = objectives0.map(o => makeField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    memory = new Map(); unitState = new Map();
  },
  tick(o) {
    tickNow = o.tick;
    // --- contact memory with velocity ---
    const seen = new Set();
    for (const c of o.contacts) {
      seen.add(c.id);
      const rad = c.heading / FULL * 2 * Math.PI;
      const vx = Math.cos(rad) * c.speed, vy = Math.sin(rad) * c.speed;
      const prev = memory.get(c.id);
      memory.set(c.id, { id: c.id, x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac,
        vx: prev ? (prev.vx + vx) / 2 : vx, vy: prev ? (prev.vy + vy) / 2 : vy, last: o.tick });
    }
    for (const [id, m] of memory) if (o.tick - m.last > 400) memory.delete(id);
    const alive = o.units.filter(u => u.alive);
    const myScore = o.score[side], enScore = o.score[1 - side];
    const ticksLeft = R.maxTicks - o.tick;
    // objective ranking: weight, contested/held-by-enemy first, skip safely held unless late
    const objRank = (o.objectives || []).map((ob, i) => {
      let s = ob.weight * 10;
      if (ob.owner === 1 - side) s += 25;
      else if (ob.state === "contested") s += 18;
      else if (ob.owner === side && ob.state === "held") s -= 12;
      return { i, ob, s };
    }).sort((a, b) => b.s - a.s);
    const mainObj = objRank[0], flankObj = objRank[1] || objRank[0];

    // primary focus target: weakest valuable visible enemy near the squad centre
    let cx = 0, cy = 0;
    for (const u of alive) { cx += u.x; cy += u.y; }
    if (alive.length) { cx /= alive.length; cy /= alive.length; }
    let focus = null, focusScore = -Infinity;
    for (const c of o.contacts) {
      const dTiles = dist(cx, cy, c.x, c.y) / FP;
      const s = (KIND_VALUE[c.kind] || 1) * 30 - (c.hpFrac / FP) * 45 - dTiles * 0.9;
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    const orders = [];
    alive.forEach((u, idx) => {
      const spec = R.units[u.kind];
      const order = { id: u.id };
      let st = unitState.get(u.id);
      if (!st) { st = { blockedUntil: 0, strafeDir: idx % 2 ? 1 : -1, lastHp: u.hp }; unitState.set(u.id, st); }
      if (u.blocked && o.tick >= st.blockedUntil) st.blockedUntil = o.tick + 12;
      const hurt = u.hp < st.lastHp; st.lastHp = u.hp;

      // choose this unit's target: focus if in/near range, else nearest visible
      let target = null, tDist = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const bonus = focus && c.id === focus.id ? 6 * FP : 0;
        if (d - bonus < tDist) { tDist = d; target = c; }
      }
      const tMem = target ? memory.get(target.id) : null;
      const band = BAND[u.kind] || [10, 20];
      const gun = spec.gun;

      // --- decide movement goal ---
      let goalField = null, goalPoint = null, wantAng = null, throttle = 1, holdStill = false;
      const isFlank = u.kind === "scout" || u.kind === "drone";
      const myObj = isFlank && flankObj ? flankObj : mainObj;
      const lowHp = u.hp <= (u.maxHp || 100) * 0.22;
      if (target && u.kind !== "drone") {
        const dTiles = tDist / FP;
        if (dTiles > band[1]) { // close in (direct steering, terrain fan)
          wantAng = angTo(u.x, u.y, target.x, target.y);
        } else if (dTiles < band[0]) { // kite away, keep gun on target
          wantAng = angTo(target.x, target.y, u.x, u.y);
          throttle = 0.85;
        } else {
          // in band: halt to shoot when gun ready; strafe while reloading
          if (u.reload <= 2 && gun.mode !== "none") holdStill = true;
          else {
            if (o.tick % 55 === 0) st.strafeDir *= -1;
            wantAng = (angTo(u.x, u.y, target.x, target.y) + st.strafeDir * 1024) & (FULL - 1);
            throttle = 0.55;
          }
        }
      } else if (target && u.kind === "drone") {
        const dTiles = tDist / FP;
        if (dTiles < band[0]) wantAng = angTo(target.x, target.y, u.x, u.y);
        else if (dTiles > band[1]) wantAng = angTo(u.x, u.y, target.x, target.y);
        else wantAng = (angTo(u.x, u.y, target.x, target.y) + 1024) & (FULL - 1), throttle = 0.7;
      } else {
        // no contact: hunt last-known contact if fresh and we are a combat unit,
        // otherwise take objectives. Drone scouts toward enemy spawn side objective.
        let hunt = null;
        for (const m of memory.values())
          if (o.tick - m.last < 160 && (!hunt || m.last > hunt.last)) hunt = m;
        if (hunt && u.kind !== "artillery" && myScore >= enScore - 200) {
          const px = hunt.x + hunt.vx * (o.tick - hunt.last);
          const py = hunt.y + hunt.vy * (o.tick - hunt.last);
          goalPoint = [px, py];
        } else if (myObj) {
          const ob = myObj.ob;
          const dObj = dist(u.x, u.y, ob.x, ob.y) / FP;
          const radiusTiles = (R.hill ? R.hill.radius : 6 * FP) / FP;
          if (dObj <= radiusTiles * 0.7 && ob.owner === side) {
            // holding: small patrol inside the ring, face enemy spawn
            const eSpawn = M.spawns[1 - side];
            order.turret = angTo(u.x, u.y, eSpawn[0] * FP, eSpawn[1] * FP);
            holdStill = true;
          } else goalField = fields[myObj.i];
        }
      }
      // artillery keeps distance from any remembered enemy
      if (u.kind === "artillery") {
        let near = null, nd = Infinity;
        for (const m of memory.values()) { const d = dist(u.x, u.y, m.x, m.y); if (d < nd) { nd = d; near = m; } }
        if (near && nd < 16 * FP) { wantAng = angTo(near.x, near.y, u.x, u.y); goalField = null; goalPoint = null; holdStill = false; }
      }
      // dodge incoming artillery
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP && u.kind !== "drone") {
          wantAng = (angTo(u.x, u.y, inc.x, inc.y) + 1024) & (FULL - 1);
          goalField = null; goalPoint = null; holdStill = false; throttle = 1;
        }
      }
      // low-hp combat units fall back toward spawn when pressed
      if (lowHp && target && tDist < 18 * FP && u.kind !== "scout") {
        goalPoint = [spawn[0] * FP + FP / 2, spawn[1] * FP + FP / 2];
        goalField = null; wantAng = null; holdStill = false;
      }

      if (o.canMove && !holdStill) {
        if (o.tick < st.blockedUntil) {
          order.throttle = -FP; order.steer = st.strafeDir * FP;
        } else {
          let ang = wantAng;
          if (ang === null && goalField) ang = fieldHeading(goalField, u.x, u.y);
          if (ang === null && goalPoint) ang = angTo(u.x, u.y, goalPoint[0], goalPoint[1]);
          if (ang !== null && u.kind !== "drone") {
            // terrain fan: prefer headings whose 1.6-tile lookahead is passable
            let chosen = ang;
            for (const off of [0, 256, -256, 512, -512, 768, -768, 1024, -1024]) {
              const a = (ang + off) & (FULL - 1), rad = a / FULL * 2 * Math.PI;
              if (tilePass(Math.floor((u.x + Math.cos(rad) * FP * 1.6) / FP),
                           Math.floor((u.y + Math.sin(rad) * FP * 1.6) / FP))) { chosen = a; break; }
            }
            ang = chosen;
          }
          if (ang !== null) drive(order, u, ang, throttle);
        }
      }

      // --- weapons ---
      if (target && tMem) {
        const leadTicks = gun.shellSpeed > 0 ? tDist / gun.shellSpeed : 0;
        const aimX = Math.round(target.x + tMem.vx * leadTicks);
        const aimY = Math.round(target.y + tMem.vy * leadTicks);
        if (gun.mode === "direct" && u.kind !== "missile") {
          order.aimAt = [aimX, aimY];
          const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, aimX, aimY))) <= Math.max(14, gun.aimTolerance);
          // friendly-fire lane check
          let laneClear = true;
          for (const f of alive) {
            if (f.id === u.id || f.kind === "drone") continue;
            const vx = aimX - u.x, vy = aimY - u.y, L2 = vx * vx + vy * vy;
            if (!L2) continue;
            let t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / L2;
            if (t > 0.05 && t < 0.95) {
              const px = u.x + vx * t, py = u.y + vy * t;
              if (dist(f.x, f.y, px, py) < 1.15 * FP) { laneClear = false; break; }
            }
          }
          if (u.reload === 0 && aimed && laneClear && tDist <= gun.maxRange && tDist >= (gun.minRange || 0)
              && (u.ammo === undefined || u.ammo !== 0)) order.fire = true;
        } else if (u.kind === "missile") {
          order.target = target.id;
          order.aimAt = [aimX, aimY];
          const locked = u.lockTarget === target.id && u.lockTicks >= (gun.lockTicks || 40);
          if (locked && u.reload === 0 && tDist <= gun.maxRange && tDist >= gun.minRange && u.ammo !== 0)
            order.fire = true;
        } else if (gun.mode === "indirect") {
          const flight = 40 + (tDist / FP); // ticks until impact
          const ax = Math.round(target.x + tMem.vx * flight);
          const ay = Math.round(target.y + tMem.vy * flight);
          const dAim = dist(u.x, u.y, ax, ay);
          // don't splash our own squad
          let ownClear = true;
          for (const f of alive) if (dist(f.x, f.y, ax, ay) < 3.6 * FP) { ownClear = false; break; }
          if (u.reload === 0 && ownClear && dAim >= gun.minRange && dAim <= gun.maxRange && u.ammo !== 0)
            order.fire = [ax, ay];
          else if (spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange) order.fire = true;
        } else if (spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange) {
          order.fire = true;
        }
      }
      // engineer abilities
      if (u.kind === "engineer" && u.charges) {
        if (target && tDist < 10 * FP && u.charges.smoke > 0 && (hurt || lowHp)) order.ability = "smoke";
        else if (myObj && dist(u.x, u.y, myObj.ob.x, myObj.ob.y) < 5 * FP && u.charges.mine > 0 && o.tick % 200 === 0)
          order.ability = "mine";
      }
      orders.push(order);
    });
    return { units: orders };
  },
};
