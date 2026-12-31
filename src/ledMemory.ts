import { SZ_BUS } from './config.ts';
import type { Board, Controller, LedMemory, Settings } from './types.ts';

/** Bytes one output needs for its LED driver, and the data size WLED adds once the output is running. */
function driverBytes(
  px: number,
  bd: Board,
  dmaPin: boolean,
  i2s: boolean,
): { drv: number; data: number } {
  if (bd.mem === 8) {
    const buf = dmaPin ? px * 5 : px;
    return { drv: buf, data: buf };
  }
  if (i2s) return { drv: px, data: 100 + px * 4 };
  return { drv: px * 2, data: 100 + px * 2 };
}

/* LED memory as WLED 16.0.1 checks it. UI (settings_leds.htm getMem): pixel buffers 8 B/LED + driver buffer + shared I2S DMA.
   Boot (FX_fcn.cpp finalizeInit): each output is checked against MAX_LED_MEMORY+1 KB with every earlier output counted
   as memUsage() plus getBusSize(); an output that fails becomes a placeholder. Driver buffers per output (bus_wrapper.h memUsage / getDataSize):
   ESP32 RMT 2x / 100+2x, I2S 1x / 100+4x; ESP8266 UART 1x / 1x, GPIO3 DMA 5x / 5x. SZ_BUS approximates sizeof(BusDigital). */
export function ledMemory(
  c: Pick<Controller, 'outs'>,
  s: Pick<Settings, 'rgbw'>,
  bd: Board,
): LedMemory {
  const ch = s.rgbw ? 4 : 3,
    lim = bd.mem * 1024,
    onI2s = (j: number) => !!bd.i2s && j >= bd.rmt;
  const nI2s = c.outs.filter((_, j) => onI2s(j)).length,
    parallelFrom = bd.par ? 1 : 2,
    lanes = nI2s >= parallelFrom ? 8 : 1;
  let used = 0,
    ui = 0,
    dma = 0,
    fail = -1,
    peak = 0;
  c.outs.forEach((o, j) => {
    const n = o.len + o.skip,
      i2s = onI2s(j),
      { drv, data } = driverBytes(n * ch, bd, !!bd.dma && j === 0, i2s),
      memU = 8 * n + SZ_BUS + drv;
    if (i2s) dma = Math.max(dma, 3 * o.len * ch * lanes);
    const chk = used + memU + dma,
      bad = chk > lim + 1024;
    if (!bad || fail < 0) peak = Math.max(peak, chk);
    if (bad && fail < 0) fail = j;
    used += memU + (bad ? 16 : SZ_BUS + data);
    ui += 8 * n + drv;
  });
  return {
    uiKB: (ui + dma) / 1024,
    bootKB: peak / 1024,
    dmaKB: dma / 1024,
    fail,
    overUI: ui + dma > lim,
    i2sOuts: nI2s,
  };
}
