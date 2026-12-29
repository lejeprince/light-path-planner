import { expect } from 'vitest';
import page from '../../index.html?raw';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Test files run side by side on one origin: give each its own database, so none sees another's projects.
const openDb = indexedDB.open.bind(indexedDB);
const suffix = '-' + crypto.randomUUID();
indexedDB.open = (name, version) => openDb(name + suffix, version);

/** Check until the result is there. A fixed wait is too short whenever the machine is slow. */
export const until = <T>(read: () => T): ReturnType<typeof expect.poll<T>> =>
  expect.poll(read, { timeout: 8000 });

/** Time for a repeated or undone action to show. Too short only misses a bug; it never fails a good page. */
export const settle = (): Promise<void> => sleep(500);

/** The last message. Read here, not in #status, where a late autosave can write over it. */
export const said = (): string | null => q('#live').textContent;

export interface FakeHost {
  saved: { filename: string; data: Blob }[];
  prompts: string[];
  reply: unknown;
  /** When set, both kinds of Claude request fail with this. */
  error?: unknown;
}

export function installHost(
  reply: unknown,
  jsonFails = false,
  extra: Record<string, unknown> = {},
): FakeHost {
  const fake: FakeHost = { saved: [], prompts: [], reply };
  const sampler = Object.assign(
    (prompt: string): Promise<{ text: string }> => {
      fake.prompts.push(prompt);
      return Promise.resolve({
        text:
          typeof fake.reply === 'string'
            ? fake.reply
            : 'noise ' + JSON.stringify(fake.reply) + ' noise',
      });
    },
    {
      json: (prompt: string): Promise<unknown> => {
        fake.prompts.push(prompt);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the host rejects with plain objects
        if (fake.error) return Promise.reject(fake.error);
        return jsonFails ? Promise.reject(new Error('not json')) : Promise.resolve(fake.reply);
      },
      limits: () => Promise.resolve({ images: true }),
    },
  );
  const services: Record<string, unknown> = {
    downloads: {
      save: (f: { filename: string; data: Blob }) => {
        fake.saved.push(f);
        return Promise.resolve();
      },
    },
    sample: sampler,
    ...extra,
  };
  window.claude = {
    use: (name: string) =>
      name in services ? Promise.resolve(services[name]) : Promise.reject(new Error('no ' + name)),
  };
  return fake;
}

export async function boot(): Promise<void> {
  const parsed = new DOMParser().parseFromString(page, 'text/html');
  parsed.querySelectorAll('script').forEach((el) => el.remove());
  document.body.replaceChildren(...parsed.body.childNodes);
  // Synthetic pointer events have no active pointer for the browser to capture.
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  await import('../../src/main.ts');
  await sleep(400);
}

export const q = <T extends Element = HTMLElement>(s: string): T => {
  const el = document.querySelector<T>(s);
  if (!el) throw new Error('missing ' + s);
  return el;
};

export const all = <T extends Element = HTMLElement>(s: string): T[] => [
  ...document.querySelectorAll<T>(s),
];

export function key(k: string, init: KeyboardEventInit = {}): void {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...init }));
  document.body.dispatchEvent(new KeyboardEvent('keyup', { key: k, bubbles: true, ...init }));
}

export function ptr(type: string, x: number, y: number, id = 1): void {
  const cv = q<HTMLCanvasElement>('#cv');
  const r = cv.getBoundingClientRect();
  cv.dispatchEvent(
    new PointerEvent(type, {
      pointerId: id,
      clientX: r.left + x,
      clientY: r.top + y,
      bubbles: true,
      isPrimary: true,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
    }),
  );
}

export async function tapAt(x: number, y: number): Promise<void> {
  ptr('pointerdown', x, y);
  ptr('pointerup', x, y);
  await sleep(20);
}

/** Press the suggest button. The panel offers it only when rendered after the photo has loaded. */
export async function askForRuns(): Promise<void> {
  await until(() => {
    q('[data-tab="plan"]').click();
    return document.querySelector('#aiBtn') !== null;
  }).toBe(true);
  q('#live').textContent = '';
  q('#aiBtn').click();
}

/** Load a plan through the page's own import button. */
export async function importPlan(plan: unknown): Promise<void> {
  q('[data-tab="gear"]').click();
  const input = q<HTMLInputElement>('#impIn');
  const dt = new DataTransfer();
  dt.items.add(new File([JSON.stringify(plan)], 'plan.json', { type: 'application/json' }));
  input.files = dt.files;
  q('#live').textContent = '';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await until(said).toBe('Project imported');
}
