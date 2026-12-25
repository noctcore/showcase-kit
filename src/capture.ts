import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import type { Browser, BrowserContext, ElementHandle, Page } from 'playwright';
import sharp from 'sharp';
import { launchBrowser, loadPlaywright } from './browser.js';
import { isImageConfig, isTtyConfig } from './config/resolve.js';
import type { CdpTarget, ResolvedConfig, ResolvedWebConfig, ResolvedWebShot, UrlTarget } from './config/types.js';
import { ShowcaseError } from './errors.js';
import {
  devToolsEndpoint,
  freePort,
  freezeContextOptions,
  freezeNetwork,
  freezeEmulation,
  freezeScope,
  freezeStorage,
  hostOf,
  type NetworkFreeze,
  needsReload,
  parkPointer,
  targetIdOf,
  withBrowserMark,
  reloadForShot,
} from './freeze.js';
import { waitForLoad } from './load.js';
import { log } from './log.js';
import { isGotoNav, navUrl, outputPath, select } from './paths.js';
import { answers, startCommand, waitForUrl, type StartedProcess } from './process.js';
import { trimTrailing } from './text.js';

export interface CaptureOptions {
  /** Shot ids to capture. Default: all. */
  only?: string[];
  /** Languages to capture. Default: all in the config. */
  langs?: string[];
}

export interface CapturedFile {
  lang: string;
  id: string;
  path: string;
  width: number;
  height: number;
}

export interface CaptureResult {
  files: CapturedFile[];
}

// Transitions would still be running when the shutter fires after a click; the caret blinks.
const DETERMINISM_CSS = `*, *::before, *::after {
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  caret-color: transparent !important;
}`;

interface Session {
  config: ResolvedWebConfig;
  /** The absolute URL a path or URL `nav` visits. */
  resolveNav: (goto: string) => string;
  /** Write a PNG of the page's viewport at device pixels. */
  screenshot: (page: Page, path: string) => Promise<void>;
}

/**
 * Playwright's own screenshot, which disables animations and hides the caret itself. The page comes to the front
 * first: once it has opened a popup, full Chromium on Linux can stop drawing it (seen with the builds of Playwright 1.54
 * to 1.58, not 1.65), and the screenshot then waits for a frame that never comes.
 */
async function playwrightScreenshot(page: Page, path: string): Promise<void> {
  await page.bringToFront();
  await page.screenshot({ path, type: 'png', animations: 'disabled', caret: 'hide', scale: 'device' });
}

/**
 * The screenshot when `target.waitUntil` is not `load`: Chromium's own capture, as cdp mode takes it. Playwright's
 * screenshot waits for the page's fonts, and in older Chromiums (Playwright 1.54 and 1.58, not 1.65) `document.fonts.ready` does not settle until the
 * page fires `load`, so on a page whose `load` never comes it would wait for exactly what `waitUntil` skipped.
 */
function cdpScreenshot(config: ResolvedWebConfig): Session['screenshot'] {
  return (page, path) => cdpViewportShot(page, path, config);
}

async function cdpViewportShot(page: Page, path: string, config: ResolvedWebConfig): Promise<void> {
  await page.bringToFront();
  await freezeAnimations(page);
  const cdp = await page.context().newCDPSession(page);
  try {
    // A clip at the device scale (the page's own pixel ratio is the emulated one, but the capture ignores it), at the
    // scroll position: a clip is in page coordinates, so without the visual viewport's offset a scrolled page is shifted.
    const { cssVisualViewport } = await cdp.send('Page.getLayoutMetrics');
    const { width, height } = config.viewport;
    const clip = { x: cssVisualViewport.pageX, y: cssVisualViewport.pageY, width, height, scale: config.deviceScaleFactor };
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
    await writeFile(path, Buffer.from(data, 'base64'));
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** How long `settle` waits for `document.fonts.ready` when the kit does not wait for `load`: see `cdpScreenshot`. */
const FONTS_READY_MS = 3_000;

/**
 * `shoot`, refused when `freeze.network` could not hold a target: no shot is taken once something ran with the network
 * open, and an image taken while it happened is removed.
 */
function heldShot(held: NetworkFreeze | undefined, shoot: Session['screenshot']): Session['screenshot'] {
  if (!held) return shoot;
  return async (page, path) => {
    await held.check();
    await shoot(page, path);
    try {
      await held.check();
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
  };
}

/**
 * After the last shot of a language: wait for every hold still in flight, and fail the capture, removing that
 * language's images, when `freeze.network` could not hold a target (a hold that failed near the end of the capture).
 */
async function afterShots(held: NetworkFreeze | undefined, files: CapturedFile[], lang: string): Promise<void> {
  if (!held) return;
  try {
    await held.check(true);
  } catch (error) {
    for (const file of files.filter(captured => captured.lang === lang)) await rm(file.path, { force: true });
    throw error;
  }
}

/** Capture raw screenshots of every selected shot in every selected language. */
export async function capture(config: ResolvedConfig, options: CaptureOptions = {}): Promise<CaptureResult> {
  if (isTtyConfig(config)) {
    const selection = select(config, options.only, options.langs);
    // Loaded only in tty mode: it pulls in the terminal engine (xterm and the PTY package).
    const { captureTty } = await import('./tty/capture.js');
    const { files, failures } = await captureTty(config, selection.shots, selection.langs);
    throwOnFailures(failures, files);
    return { files };
  }
  if (isImageConfig(config)) {
    const selection = select(config, options.only, options.langs);
    // Loaded only in image mode, and it never touches Playwright: the images already exist.
    const { captureImage } = await import('./capture-image.js');
    const { files, failures } = await captureImage(config, selection.shots, selection.langs);
    throwOnFailures(failures, files);
    return { files };
  }
  const selection = select(config, options.only, options.langs);
  let started: StartedProcess | undefined;
  try {
    started = await startTarget(config);
    const files =
      config.target.mode === 'url'
        ? await captureUrl(config, config.target, selection.shots, selection.langs)
        : await captureCdp(config, config.target, selection.shots, selection.langs);
    return { files };
  } finally {
    await started?.stop();
  }
}

async function startTarget(config: ResolvedWebConfig): Promise<StartedProcess | undefined> {
  const { target } = config;
  const probe = target.mode === 'url' ? target.url : cdpVersionUrl(target);
  if (!target.start) {
    if (probe && !(await answers(probe))) {
      throw new ShowcaseError(
        `${probe} is not answering. Start the app first, or set target.start to a command that starts it.`,
      );
    }
    return undefined;
  }
  if (target.mode === 'url' && target.reuseExisting !== false && (await answers(target.url))) {
    log.info(`${target.url} already answers, reusing it (set target.reuseExisting: false to always start).`);
    return undefined;
  }
  log.info(`Starting \`${target.start}\``);
  const started = startCommand(target.start, { cwd: target.cwd ?? config.root, env: target.env });
  if (probe) {
    try {
      await waitForUrl(probe, { timeoutMs: target.readyTimeoutMs, process: started });
    } catch (error) {
      await started.stop();
      throw error;
    }
  }
  return started;
}

/** The HTTP endpoint that tells whether a CDP server is up, or undefined for a bare ws:// URL. */
function cdpVersionUrl(target: CdpTarget): string | undefined {
  const url = target.cdpUrl ?? '';
  return /^https?:/.test(url) ? `${trimTrailing(url, '/')}/json/version` : undefined;
}

async function captureUrl(
  config: ResolvedWebConfig,
  target: UrlTarget,
  shots: ResolvedWebShot[],
  langs: string[],
): Promise<CapturedFile[]> {
  const network = config.freeze?.network;
  // `freeze.network` holds the browser's targets over a DevTools connection of the kit's own, on a loopback port.
  const port = network === undefined ? undefined : await freePort();
  const browser: Browser = await launchBrowser(config, port === undefined ? [] : [`--remote-debugging-port=${String(port)}`]);
  const files: CapturedFile[] = [];
  const failures: string[] = [];
  let held: NetworkFreeze | undefined;
  try {
    if (network !== undefined && port !== undefined) {
      // Redirect hops, frames and workers, which the context routes below do not see.
      const endpoint = await devToolsEndpoint(`http://127.0.0.1:${String(port)}`);
      held = await withBrowserMark(browser, mark =>
        freezeNetwork({ endpoint, network, localHosts: hostOf(target.url), everyPage: true, mark, port }),
      );
    }
    for (const lang of langs) {
      const context = await browser.newContext({
        viewport: config.viewport,
        deviceScaleFactor: config.deviceScaleFactor,
        colorScheme: config.colorScheme,
        reducedMotion: 'reduce',
        locale: lang,
        ...freezeContextOptions(config.freeze),
      });
      try {
        if (config.freeze) {
          // On the context before the first page load, so the app starts frozen and nothing needs a reload.
          await freezeScope(context, config.freeze, hostOf(target.url));
          await freezeStorage(context, config.freeze, lang);
        }
        const page = await context.newPage();
        // Before the first request, so the kit intercepts the page, its frames and workers from the start.
        if (held) await held.hold(await targetIdOf(page));
        const { readyMs } = config.timeouts;
        await waitForLoad(page, config, readyMs, () => page.goto(target.url, { waitUntil: config.target.waitUntil, timeout: readyMs }));
        await runSetup(config, page, context, lang);
        const session: Session = {
          config,
          resolveNav: goto => navUrl(goto, target.url),
          screenshot: heldShot(held, config.target.waitUntil === 'load' ? playwrightScreenshot : cdpScreenshot(config)),
        };
        await shootAll(session, page, shots, lang, files, failures);
        await afterShots(held, files, lang);
      } finally {
        await context.close();
      }
    }
  } finally {
    await held?.undo();
    await browser.close();
  }
  throwOnFailures(failures, files);
  return files;
}

async function captureCdp(
  config: ResolvedWebConfig,
  target: CdpTarget,
  shots: ResolvedWebShot[],
  langs: string[],
): Promise<CapturedFile[]> {
  const { chromium } = await loadPlaywright();
  const cdpUrl = target.cdpUrl ?? '';
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: config.timeouts.readyMs });
  const files: CapturedFile[] = [];
  const failures: string[] = [];
  try {
    const page = await pickPage(browser, target, config.timeouts.readyMs);
    log.info(`Attached to ${page.url()}`);
    const context = page.context();
    const cdp = await context.newCDPSession(page);
    // The app's window decides its own size; override it so every machine produces the same pixels.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: config.viewport.width,
      height: config.viewport.height,
      deviceScaleFactor: config.deviceScaleFactor,
      mobile: false,
    });
    await page.emulateMedia({ colorScheme: config.colorScheme, reducedMotion: 'reduce' });
    const { freeze } = config;
    const nothing = async (): Promise<void> => {};
    let undoScope = nothing;
    let undoStorage = nothing;
    let undoNetwork = nothing;
    let held: NetworkFreeze | undefined;
    try {
      if (freeze?.network !== undefined) {
        // The captured page and what it starts from now on: redirect hops, frames and workers pass no page route.
        const { targetInfo } = await cdp.send('Target.getTargetInfo');
        const endpoint = await devToolsEndpoint(target.cdpUrl ?? '');
        const network = await freezeNetwork({ endpoint, network: freeze.network, localHosts: hostOf(page.url()), everyPage: false, mark: null, port: null });
        held = network;
        undoNetwork = () => network.undo();
        await network.hold(targetInfo.targetId);
      }
      if (freeze) {
        // On the captured page only, not the app's other windows. The page is already running, so it reloads
        // below for the clock, the seed, the storage and the WebSocket blocking to reach the app's first script.
        await freezeEmulation(cdp, freeze);
        // Bounded: Playwright's `page.route` takes no timeout. On full Chromium a reload can leave behind the DevTools
        // target of the old page's worker. It does not answer `Network.setCacheDisabled`, the command `page.route` on a
        // page attached over CDP waits for, so the call never ends (issue 72). A reload of the app does not clear that
        // target, a restart does. When the bound gives up, `undoScope` never gets the setup's undo: whatever of it still
        // lands later (a route, the init scripts, a fixed clock) is cleaned up only by the disconnect below, and the
        // clock and init scripts stay in the app until it reloads.
        undoScope = await bounded('setting up the freeze routes and scripts', freezeScope(page, freeze, hostOf(page.url())), config.timeouts.readyMs);
      }
      for (const [index, lang] of langs.entries()) {
        if (freeze) {
          await undoStorage();
          undoStorage = await freezeStorage(page, freeze, lang);
          if (needsReload(freeze, index === 0)) {
            const { readyMs } = config.timeouts;
            await waitForLoad(page, config, readyMs, () => page.reload({ waitUntil: config.target.waitUntil, timeout: readyMs }));
          }
        }
        await runSetup(config, page, context, lang);
        const session: Session = {
          config,
          // The live page's URL changes with every shot, so paths resolve against its origin as before.
          resolveNav: goto => new URL(goto, page.url()).href,
          // Playwright sizes screenshots of a connected page by its own idea of the device scale factor,
          // which ignores the override above; Chromium's own capture honours it.
          screenshot: heldShot(held, async (target, path) => {
            await freezeAnimations(target);
            const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
            await writeFile(path, Buffer.from(data, 'base64'));
          }),
        };
        await shootAll(session, page, shots, lang, files, failures);
        await afterShots(held, files, lang);
      }
    } finally {
      await teardown('removing the localStorage seed', undoStorage);
      await teardown('removing the freeze routes and scripts', undoScope);
      await teardown('letting go of freeze.network', undoNetwork);
      // Undo what can be undone in someone's running window: the size override and emulated media here,
      // the injected styles after each shot. Animations finished or cancelled for the shutter stay that
      // way until the app reloads (documented in the README).
      await teardown('clearing the viewport override', () => cdp.send('Emulation.clearDeviceMetricsOverride'));
      await teardown('clearing the emulated media', () => page.emulateMedia({ colorScheme: null, reducedMotion: null }));
      await teardown('detaching the DevTools session', () => cdp.detach());
    }
  } finally {
    // For a CDP connection this disconnects; it does not close the app.
    await teardown('disconnecting from the app', () => browser.close());
  }
  throwOnFailures(failures, files);
  return files;
}

/**
 * `promise`, or a failure naming `step` after `ms`: for a Playwright call on an attached app that takes no timeout of
 * its own, so a stuck call fails the capture instead of hanging it.
 */
async function bounded<T>(step: string, promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ShowcaseError(`${step} did not finish within ${String(ms)}ms on the attached app.`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long one step of letting go of an attached app may take before the kit moves on without it. */
export const TEARDOWN_MS = 15_000;

/**
 * One step of letting go of an attached app. A step that fails is ignored (the page may be gone); a step that does not
 * finish within `TEARDOWN_MS` is named in a warning and left behind, so it cannot block the capture. The step keeps
 * running in the meantime: until its own DevTools commands answer or give up (10 s each), what it was undoing stays in
 * place, so the warning says the app may stay held for a few more seconds.
 */
export async function teardown(step: string, run: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => {
    timer = setTimeout(() => resolve('late'), TEARDOWN_MS);
  });
  const outcome = await Promise.race([run().then(() => 'done', () => 'failed'), late]);
  clearTimeout(timer);
  if (outcome === 'late') {
    log.warn(
      `  ${step} did not finish within ${String(TEARDOWN_MS / 1000)} s while letting go of the app; moving on without it. ` +
        'The app may stay held for a few more seconds while that step finishes.',
    );
  }
}

async function pickPage(browser: Browser, target: CdpTarget, timeoutMs: number): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pages = browser.contexts().flatMap(context => context.pages());
    const candidates = pages.filter(page => !page.url().startsWith('devtools://'));
    const { pageMatch } = target;
    const match =
      pageMatch === undefined
        ? candidates[0]
        : candidates.find(page =>
            typeof pageMatch === 'string' ? page.url().includes(pageMatch) : pageMatch.test(page.url()),
          );
    if (match) return match;
    if (Date.now() > deadline) {
      throw new ShowcaseError(
        `No page on the CDP connection matches ${String(pageMatch ?? 'any non-devtools page')}. ` +
          `Open pages: ${pages.map(page => page.url()).join(', ') || 'none'}`,
      );
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

async function waitReady(config: ResolvedWebConfig, page: Page): Promise<void> {
  if (!config.ready) return;
  try {
    await page.locator(config.ready).first().waitFor({ state: 'attached', timeout: config.timeouts.readyMs });
  } catch {
    throw new ShowcaseError(
      `The ready selector ${config.ready} did not appear within ${String(config.timeouts.readyMs)}ms on ${page.url()}.`,
    );
  }
}

async function runSetup(config: ResolvedWebConfig, page: Page, context: BrowserContext, lang: string): Promise<void> {
  await waitReady(config, page);
  if (!config.setup) return;
  await config.setup({ page, context, lang, mode: config.target.mode, config });
  // Setup often reloads (to apply a language or seeded state); wait for the app again.
  await page.waitForLoadState(config.target.waitUntil === 'load' ? 'load' : 'domcontentloaded');
  await waitReady(config, page);
}

async function shootAll(
  session: Session,
  page: Page,
  shots: ResolvedWebShot[],
  lang: string,
  files: CapturedFile[],
  failures: string[],
): Promise<void> {
  const { config } = session;
  for (const shot of shots) {
    const path = outputPath(config, config.outputs.raw, lang, shot.id);
    let style: ElementHandle | undefined;
    try {
      const { shotMs } = config.timeouts;
      if (await waitForLoad(page, config, shotMs, () => reloadForShot(page, config.freeze, config.target.waitUntil, shotMs))) await waitReady(config, page);
      await navigate(session, page, shot);
      await parkPointer(page, config.freeze);
      style = await settle(config, page, shot);
      await mkdir(dirname(path), { recursive: true });
      await session.screenshot(page, path);
      const { width = 0, height = 0 } = await sharp(path).metadata();
      files.push({ lang, id: shot.id, path, width, height });
      const expected = expectedSize(config);
      const note = width === expected.width && height === expected.height ? '' : ` (expected ${sizeText(expected)})`;
      log.info(`  ok    ${lang}/${shot.id}  ${String(width)}x${String(height)}${note}  ${relative(process.cwd(), path)}`);
    } catch (error) {
      const message = (error as Error).message.split('\n')[0] ?? String(error);
      failures.push(`${lang}/${shot.id}: ${message}`);
      log.error(`  FAIL  ${lang}/${shot.id}: ${message}`);
    } finally {
      // In cdp mode this is the user's live app: take the injected styles back out. A navigation may
      // already have dropped the tag, so a failed removal is fine.
      await style?.evaluate(node => (node as Element).remove()).catch(() => {});
      await style?.dispose().catch(() => {});
    }
  }
}

function expectedSize(config: ResolvedWebConfig): { width: number; height: number } {
  return {
    width: Math.round(config.viewport.width * config.deviceScaleFactor),
    height: Math.round(config.viewport.height * config.deviceScaleFactor),
  };
}

function sizeText({ width, height }: { width: number; height: number }): string {
  return `${String(width)}x${String(height)}`;
}

async function navigate(session: Session, page: Page, shot: ResolvedWebShot): Promise<void> {
  const { config } = session;
  const { nav } = shot;
  const timeout = config.timeouts.shotMs;
  if (nav === undefined) return;
  if (typeof nav === 'function') {
    await nav(page);
    return;
  }
  let goto: string | undefined;
  let click: string | undefined;
  if (typeof nav === 'string') {
    if (isGotoNav(nav)) goto = nav;
    else click = nav;
  } else if ('goto' in nav) {
    goto = nav.goto;
  } else {
    click = nav.click;
  }
  if (goto !== undefined) {
    await waitForLoad(page, config, timeout, () => page.goto(session.resolveNav(goto), { waitUntil: config.target.waitUntil, timeout }));
    await waitReady(config, page);
  } else if (click !== undefined) {
    await page.locator(click).first().click({ timeout });
  }
}

/** Wait for the view to be still and inject the determinism CSS. Returns the style tag, for removal. */
async function settle(config: ResolvedWebConfig, page: Page, shot: ResolvedWebShot): Promise<ElementHandle> {
  const timeout = config.timeouts.shotMs;
  if (shot.waitFor) {
    await page.locator(shot.waitFor).first().waitFor({ state: 'visible', timeout });
  }
  // Dev servers with HMR or polling never go idle; this wait is best effort and bounded.
  if (config.timeouts.networkIdleMs > 0) {
    await page.waitForLoadState('networkidle', { timeout: config.timeouts.networkIdleMs }).catch(() => {
      log.debug(`  network did not go idle within ${String(config.timeouts.networkIdleMs)}ms, continuing`);
    });
  }
  const style = await page.addStyleTag({ content: DETERMINISM_CSS + (config.css ? `\n${config.css}` : '') });
  const fontsMs = config.target.waitUntil === 'load' ? undefined : FONTS_READY_MS;
  const fontsTimedOut = await page.evaluate(async fontsMs => {
    // Without a bound unless the kit skipped `load`, where an older Chromium holds this until `load` (never, maybe).
    const bound = fontsMs === undefined ? [] : [new Promise<boolean>(resolve => setTimeout(() => resolve(true), fontsMs))];
    const timedOut = await Promise.race([document.fonts.ready.then(() => false), ...bound]);
    // Two frames: one for pending style changes to apply, one for them to paint.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return timedOut;
  }, fontsMs);
  if (fontsTimedOut) {
    log.warn(`  ${shot.id}: web fonts did not settle within ${String(FONTS_READY_MS)}ms (the wait is limited because target.waitUntil is not 'load'), so the shot may use fallback fonts`);
  }
  if (shot.delayMs > 0) await page.waitForTimeout(shot.delayMs);
  return style;
}

/** What Playwright's `animations: 'disabled'` does: finish finite animations, reset infinite ones. */
async function freezeAnimations(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (const animation of document.getAnimations()) {
      if (animation.effect?.getComputedTiming().iterations === Infinity) animation.cancel();
      else animation.finish();
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

function throwOnFailures(failures: string[], files: CapturedFile[]): void {
  if (failures.length === 0) return;
  throw new ShowcaseError(
    `${String(failures.length)} shot(s) failed (${String(files.length)} captured):\n` +
      failures.map(failure => `  - ${failure}`).join('\n'),
  );
}
