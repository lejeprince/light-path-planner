import { BOARDS, MAX_PER_OUT, MIN_OUT_MA, PSU } from './config.ts';
import { lpf, oriented, plen, pointAt, pxPerFt } from './geometry.ts';
import { ledMemory } from './ledMemory.ts';
import type {
  Board,
  Computed,
  Controller,
  Output,
  PixelController,
  PixelFields,
  Project,
  Psu,
  Pt,
  Run,
  RunRow,
  Settings,
  View,
  ViewCalc,
} from './types.ts';
import { dist } from './util.ts';

/** True for a controller computed in smart-pixel mode. */
export const isPixel = (c: Controller): c is PixelController => 'ampsMax' in c;

/** WLED segment JSON for one controller; `s` is the project's settings. */
export const segJson = (c: Controller, s: Settings): string => {
  const seg: { id: number; start?: number; stop: number; n?: string }[] = c.segs.map((g, j) => ({
    id: j,
    start: g.start,
    stop: g.stop,
    n: g.n,
  }));
  const lim = Math.min(s.maxSeg, (BOARDS[s.board] || BOARDS.esp32).seg);
  for (let k = seg.length; k < lim; k++) seg.push({ id: k, stop: 0 });
  return JSON.stringify({ on: true, seg });
};

/** Longest run that is worked out, and the most power-feed marks drawn, so a hostile project cannot hang the page. */
const MAX_RUN_FT = 10000,
  MAX_MARKS = 5000;

/** Where the walk along one photo's runs has got to. */
interface Walk {
  s: Settings;
  v: View;
  calc: ViewCalc;
  c: Controller;
  /** End of the last run, or the photo's entry point. */
  prev: Pt | null;
  /** The cable from the previous photo is still to be counted. */
  linkPending: boolean;
}

const newController = (v: View, s: Settings): Controller => ({
  name: v.name,
  views: [],
  ctrlView: v.id,
  ctrlPt: v.start || null,
  leds: 0,
  lit: 0,
  cum: 0,
  next: s.inject,
  strands: 0,
  chain: 0,
  feeds: 0,
  segs: [],
  outs: [],
  capped: 0,
  marks: 0,
  jump: 0,
  unknown: 0,
  unknownJumps: 0,
  unknownLinks: 0,
  flagged: 0,
  nulls: 0,
  skips: 0,
  idx: 0,
  bigRuns: [],
});

const jumpWarn = (ft: number | null, s: Settings): boolean =>
  s.mode === 'pixel' && ft != null && ft > s.jumpMax;

/** A run's length in feet: the typed length, else measured by the photo's scale, else unknown. */
function runFeet(r: Run, pxl: number, k: number | null): number | null {
  if (r.ovr != null && r.ovr > 0) return r.ovr;
  return k && pxl > 0 ? pxl / k : null;
}

/** Start an output for a run when there is none yet or the run would overfill the current one. */
function openOutput(c: Controller, r: Run, leds: number, s: Settings): Output | null {
  const last = c.outs.at(-1);
  if (last && (last.len <= 0 || last.len + leds <= s.ledsPerPin)) return null;
  const o: Output = {
    start: c.idx,
    leds: 0,
    len: 0,
    skip: 0,
    dataFt: null,
    dataKnown: false,
    why: '',
    first: !last,
  };
  c.outs.push(o);
  if (leds > s.ledsPerPin) c.bigRuns.push(r.name);
  return o;
}

/** A long jump at the start of an output: skip one LED as a signal repeater, or flag it. */
function repeatAtStart(c: Controller, o: Output, s: Settings): void {
  if (s.nullPx) {
    o.skip = 1;
    c.skips++;
  } else c.flagged++;
}

/** A long jump inside an output: add one unlit LED as a signal repeater if allowed, and flag it. */
function repeatInline(c: Controller, s: Settings): void {
  const last = c.outs.at(-1);
  if (!last) return;
  c.flagged++;
  if (!s.nullPx) return;
  c.idx += 1;
  c.nulls++;
  last.len += 1;
}

/** A later output gets its own data line from the controller; the cable from the previous photo is not used. */
function addDataLine({ s, v, calc, c }: Walk, o: Output, first: Pt): void {
  if (v.id !== c.ctrlView) o.why = 'other';
  else if (!c.ctrlPt) o.why = 'noctrl';
  else if (!calc.k) o.why = 'noscale';
  else {
    const ft = dist(c.ctrlPt, first) / calc.k,
      warn = jumpWarn(ft, s);
    o.dataFt = ft;
    o.dataKnown = true;
    c.jump += ft;
    calc.jumps.push({ a: c.ctrlPt, b: first, ft, warn, out: true });
    if (warn) repeatAtStart(c, o, s);
  }
}

/** Feet of cable from the previous photo; null when it has not been entered. */
function takeLink({ v, c }: Walk): number | null {
  if (v.linkFt != null && v.linkFt > 0) {
    c.jump += v.linkFt;
    return v.linkFt;
  }
  c.unknownLinks++;
  return null;
}

/** One physical cable: the link from the previous photo plus the jump from this photo's entry point. */
function addCable(w: Walk, firstOut: Output | null, first: Pt): void {
  const { s, calc, c, prev } = w;
  const ft = prev && calc.k ? dist(prev, first) / calc.k : null;
  let known = !prev || ft != null,
    total = ft;
  if (ft != null) c.jump += ft;
  if (!known) c.unknownJumps++;
  if (w.linkPending) {
    const link = takeLink(w);
    if (link == null) known = false;
    else total = (total || 0) + link;
  }
  const warn = known && jumpWarn(total, s);
  if (prev) calc.jumps.push({ a: prev, b: first, ft, warn });
  if (!warn) return;
  if (firstOut) repeatAtStart(c, firstOut, s);
  else repeatInline(c, s);
}

/** Record `cnt` power feeds, drawing them only up to the mark limit. */
function addFeeds({ calc, c }: Walk, cnt: number, place: (q: number) => Pt): void {
  const show = Math.max(0, Math.min(cnt, MAX_MARKS - c.marks));
  for (let q = 0; q < show; q++) calc.feeds.push({ p: place(q) });
  c.marks += show;
  c.feeds += cnt;
}

/** Power injection every `s.inject` lit feet, carried on from run to run; `f` is feet per pixel. */
function addInjection(w: Walk, pts: Pt[], f: number): void {
  const { s, c } = w;
  let acc = c.cum;
  for (let j = 1; j < pts.length; j++) {
    const a = pts[j - 1],
      b = pts[j],
      from = acc,
      next = c.next,
      L = dist(a, b) * f;
    if (L > 0 && next < from + L) {
      const cnt = Math.ceil((from + L - next) / s.inject);
      addFeeds(w, cnt, (q) => {
        const t = (next + q * s.inject - from) / L;
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      });
      c.next += cnt * s.inject;
    }
    acc += L;
  }
  c.cum = acc;
}

/** Number a run's LEDs on the current output. */
function addLeds(w: Walk, row: RunRow, pts: Pt[], leds: number, f: number): void {
  const { s, c } = w,
    o = c.outs.at(-1) as Output,
    start = c.idx,
    stop = start + leds;
  if (c.lit === 0) addFeeds(w, 1, () => pts[0]);
  Object.assign(row, { out: c.outs.length, leds, start, stop });
  c.idx = stop;
  c.leds += leds;
  o.leds += leds;
  o.len += leds;
  c.segs.push({ n: row.r.name, start, stop });
  if (s.inject > 0) addInjection(w, pts, f);
}

/** Plug a run's strands end to end, with a new power feed each time the chain is full. */
function addStrands(w: Walk, row: RunRow, pts: Pt[], ft: number, f: number): void {
  const { s, c } = w,
    sf = Math.max(1, s.strandFt),
    mc = Math.max(1, Math.round(s.maxChain)),
    n = Math.ceil(ft / sf),
    j0 = (mc - (c.chain % mc)) % mc,
    cnt = n > j0 ? Math.ceil((n - j0) / mc) : 0;
  row.strands = n;
  c.strands += n;
  c.chain += n;
  addFeeds(w, cnt, (q) => (f > 0 ? pointAt(pts, ((j0 + q * mc) * sf) / f) : pts[0]));
}

function addRun(w: Walk, r: Run): void {
  const { s, calc, c } = w,
    px = s.mode === 'pixel',
    pts = oriented(r),
    pxl = plen(pts),
    raw = runFeet(r, pxl, calc.k),
    ft = raw == null ? null : Math.min(raw, MAX_RUN_FT);
  if (raw != null && raw > MAX_RUN_FT) c.capped++;
  const leds = px && ft != null ? Math.max(1, Math.round(ft * lpf(s))) : null;
  const opened = leds == null ? null : openOutput(c, r, leds, s);
  if (opened && !opened.first) addDataLine(w, opened, pts[0]);
  else addCable(w, opened, pts[0]);
  w.linkPending = false;
  w.prev = pts.at(-1) as Pt;

  const row: RunRow = { r, ft };
  calc.runs.push(row);
  if (ft == null) {
    c.unknown++;
    return;
  }
  const f = pxl > 0 ? ft / pxl : 0;
  if (leds != null) addLeds(w, row, pts, leds, f);
  else addStrands(w, row, pts, ft, f);
  c.lit += ft;
}

/** The smallest supply that carries `need` amps, or several of the largest. */
function pickPsu(need: number, volts: number): Psu {
  const list = PSU[volts] || PSU[12] || [],
    fit = list.find((a) => a >= need);
  if (fit) return { n: 1, a: fit };
  const top = list.at(-1) as number;
  return { n: Math.ceil(need / top), a: top };
}

/** Power supply, WLED current limits, memory and board limits for a smart-pixel controller. */
function pixelTotals(c: Controller, s: Settings, bd: Board): PixelFields {
  const ampsMax = (c.leds * s.ma) / 1000,
    amps = (ampsMax * s.bright) / 100,
    need = amps * (1 + s.headroom / 100),
    psu = c.leds ? pickPsu(need, s.volts) : null,
    budget = psu ? psu.a * psu.n * 1000 * 0.85 : 0,
    abl = Math.floor(budget / 100) * 100;
  for (const o of c.outs) {
    const share = c.idx ? Math.floor((budget * o.len) / c.idx / 100) * 100 : 0;
    o.share = share;
    o.lowMa = share < MIN_OUT_MA;
    o.maxpwr = Math.min(65000, Math.max(MIN_OUT_MA, share));
  }
  const mem = ledMemory(c, s, bd),
    memKB = Math.max(mem.uiKB, mem.bootKB - 1),
    segLimit = Math.min(s.maxSeg, bd.seg);
  return {
    ampsMax,
    amps,
    watts: amps * s.volts,
    need,
    psu,
    abl,
    mem,
    memKB,
    memPct: (memKB / bd.mem) * 100,
    overMem: mem.fail >= 0 || mem.overUI,
    overPerOut: c.outs.some((o) => o.len > MAX_PER_OUT),
    i2s: mem.i2sOuts > 0,
    ablCapped: c.outs.length > 1 ? c.outs.some((o) => (o.share as number) > 65000) : abl > 65000,
    ablOver: false,
    segLimit,
    tooManyOuts: c.outs.length > Math.min(s.maxOutputs, bd.dig),
    overBoard: c.outs.length > bd.dig,
    overMax: c.idx > bd.max,
    overSeg: c.segs.length > segLimit,
  };
}

function stringTotals(c: Controller, s: Settings): Pick<Controller, 'watts' | 'circuits'> {
  const watts = c.strands * s.strandW;
  return { watts, circuits: watts > 0 ? Math.ceil(watts / 1440) : 0 };
}

/** Lengths, LED numbering, outputs, power and WLED limits for the whole project. */
export function compute(p: Project): Computed {
  const s = p.settings,
    out: Computed = { views: {}, ctrls: [] };
  for (const v of p.views) {
    const calc: ViewCalc = { runs: [], jumps: [], feeds: [], k: pxPerFt(v) };
    out.views[v.id] = calc;
    let c = out.ctrls.at(-1);
    if (!c || v.newCtrl) {
      c = newController(v, s);
      out.ctrls.push(c);
    }
    c.views.push(v.name);
    const w: Walk = { s, v, calc, c, prev: v.start || null, linkPending: c.views.length > 1 };
    for (const r of v.runs) addRun(w, r);
  }
  const bd = BOARDS[s.board] || BOARDS.esp32;
  for (const c of out.ctrls)
    Object.assign(c, s.mode === 'pixel' ? pixelTotals(c, s, bd) : stringTotals(c, s));
  return out;
}
