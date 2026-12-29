import { beforeAll, describe, expect, test } from 'vitest';
import { boot, importPlan, installHost, q } from './boot.ts';

beforeAll(async () => {
  installHost({ runs: [] });
  await boot();
});

/* 10 px = 1 ft and 4 LEDs per ft, so a 100 px run is 10 ft and 40 LEDs. */
const run = (name: string, x: number, y = 0, extra: Record<string, unknown> = {}) => ({
  name,
  pts: [
    [x, y],
    [x + 100, y],
  ],
  ...extra,
});
const cal = { a: [0, 0], b: [100, 0], ft: 10 };
const base = {
  mode: 'pixel',
  unit: 'per_ft',
  dens: 4,
  ma: 20,
  bright: 100,
  headroom: 0,
  volts: 12,
  inject: 0,
  jumpMax: 5,
  nullPx: false,
  board: 'esp32',
  maxSeg: 32,
  ledsPerPin: 2048,
  maxOutputs: 16,
};
const show = async (
  tab: 'power' | 'wled' | 'plan',
  views: Record<string, unknown>[],
  settings: Record<string, unknown> = {},
): Promise<string> => {
  await importPlan({ name: 'Plan', settings: { ...base, ...settings }, views });
  q(`[data-tab="${tab}"]`).click();
  return (q('#panel').textContent ?? '').replace(/\s+/g, ' ');
};

describe('LPP-T-APP-ADV power and WLED advice', () => {
  test('LPP-T-APP-ADV-001 one output gets a single current limit; several get one each', async () => {
    const views = [{ name: 'Front', cal, runs: [run('a', 0), run('b', 100)] }];
    expect(await show('power', views)).toContain("Set WLED's current limiter to about 4,200 mA");
    expect(await show('power', views, { ledsPerPin: 50 })).toContain(
      'Full white would draw 1.6 A across 2 outputs.',
    );
    expect(await show('wled', views)).toContain('set Maximum PSU current to 4,200 mA.');
    expect(await show('wled', views, { ledsPerPin: 50 })).toContain(
      'turn on Use per-output limiter',
    );
  });

  test('LPP-T-APP-ADV-002 data jumps are counted in the singular and the plural', async () => {
    const one = [{ name: 'Front', cal, runs: [run('a', 0), run('b', 200)] }];
    expect(await show('power', one)).toContain(
      '1 data jump is longer than 5 ft (red on the photo). Add a null pixel or a signal booster there.',
    );
    const two = [{ name: 'Front', cal, runs: [run('a', 0), run('b', 200), run('c', 400)] }];
    expect(await show('power', two, { nullPx: true })).toContain(
      '2 data jumps are longer than 5 ft (red on the photo). A null pixel is reserved before each one',
    );
    expect(await show('wled', two, { nullPx: true })).toContain(
      'Total LED count 122, including 2 null pixels mid-chain.',
    );
  });

  test('LPP-T-APP-ADV-003 missing lengths and links are reported, and block sending', async () => {
    const views = [
      { name: 'Front', cal, runs: [run('a', 0)] },
      { name: 'Side', cal: null, start: [0, 0], runs: [run('b', 0), run('c', 0)] },
    ];
    const power = await show('power', views);
    expect(power).toContain('2 runs have no length yet and are not counted.');
    expect(power).toContain('2 jumpers are on a photo with no scale, so they are not measured');
    expect(power).toContain('Cable between photos is not entered for 1 photo;');
    expect(await show('wled', views, { nullPx: true })).toContain(
      'Not ready: 2 runs have no length, so later segments are numbered too low; cable between photos is missing, so long-jump null pixels may be missing. Fix that',
    );
  });

  test('LPP-T-APP-ADV-004 board limits are reported before sending', async () => {
    const three = [{ name: 'Front', cal, runs: [run('a', 0), run('b', 100), run('c', 200)] }];
    const outs = await show('wled', three, { board: 'c3', ledsPerPin: 40, maxSeg: 2 });
    expect(outs).toContain('3 segments is more than the 2 this build allows; merge small runs');
    expect(outs).toContain('3 outputs is more than an ESP32-C3 can drive (2); add a controller');
    const long = [{ name: 'Front', cal, runs: [run('a', 0, 0, { ovr: 525 })] }];
    const big = await show('wled', long, { board: 'esp8266' });
    expect(big).toContain("an output has more than 2,048 LEDs, WLED's per-output maximum");
    expect(big).toContain('2,100 LEDs is more than WLED renders on this board (1,536)');
    expect(big).toContain('would disable output 1 and the outputs after it');
  });

  test('LPP-T-APP-ADV-005 each output says where its data line comes from', async () => {
    const views = [{ name: 'Front', cal, start: [0, 0], runs: [run('a', 0), run('b', 0, 30)] }];
    expect(await show('wled', views, { ledsPerPin: 50 })).toMatch(/Chain start.*3 ft/);
    const unplaced = [{ ...views[0], start: null }];
    const text = await show('wled', unplaced, { ledsPerPin: 50 });
    expect(text).toContain(
      'output 2 has no measured data line because the controller is not placed',
    );
    expect(text).toMatch(/Chain start.*Not measured/);
  });

  test('LPP-T-APP-ADV-006 plain light strings show strands, cords and circuits', async () => {
    const views = [{ name: 'Front', cal, runs: [run('a', 0), run('b', 100)] }];
    const s = { mode: 'string', strandFt: 5, strandW: 400, maxChain: 2 };
    const text = await show('power', views, s);
    expect(text).toContain('4strands1,600 W13.3 A at 120 V2cords from outlets2');
    expect(await show('plan', views, s)).toContain('2 strands');
    expect(await show('wled', views, s)).toContain('WLED needs smart pixels');
  });
});
