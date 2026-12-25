import type { BrowserContext, Page } from 'playwright';
import type { Keys, ResolvedTerminalOptions, TerminalOptions, TtySession } from '../tty/types.js';

/** Navigate to a shot: click a selector, visit a path or URL, or run your own steps. */
export type NavFn = (page: Page) => Promise<void> | void;

/**
 * How to reach a shot.
 *
 * - A string starting with `/` (but not `//`) or `http(s)://` is visited as a URL. In url mode a path resolves under
 *   the target URL's path (`/docs/` with `https://x.io/app/` visits `https://x.io/app/docs/`); in cdp mode it
 *   resolves against the captured page's origin.
 * - Any other string is a selector to click.
 * - `{ click }` and `{ goto }` say which one explicitly.
 * - A function receives the page and does whatever it needs.
 */
export type Nav =
  /** A selector to click, or a path or URL to visit, told apart as above. */
  | string
  /** A selector to click. */
  | { click: string }
  /** A path or URL to visit. */
  | { goto: string }
  /** Your own steps with the page. */
  | NavFn;

/** A view to capture in url or cdp mode. */
export interface Shot {
  /** File name stem and `{id}` token. Letters, digits, `-` and `_`. */
  id: string;
  /**
   * Human name, used in frame titles and gallery alt text.
   * @default the shot's `id`
   */
  title?: string;
  /**
   * Caption under the image in the README table and the portfolio gallery.
   * @default the shot's `title`
   */
  caption?: string;
  /**
   * Alt text.
   * @default the app name and the title, as `<name>: <title>`
   */
  alt?: string;
  /** How to reach the view: a selector to click, a path or URL to visit, `{ click }`, `{ goto }` or your own steps. */
  nav?: Nav;
  /** Selector to wait for, until it is visible, after navigating. */
  waitFor?: string;
  /**
   * Extra settle time after navigating, in milliseconds.
   * @default `0`
   */
  delayMs?: number;
}

/** Your own steps in tty mode: press keys, type, wait for text. */
export type TtyNavFn = (tty: TtySession) => Promise<void> | void;

/** A shot in tty mode. Shots run in order in one app process per language, so each starts where the last ended. */
export interface TtyShot {
  /** File name stem and `{id}` token. Letters, digits, `-` and `_`. */
  id: string;
  /**
   * Human name, used in frame titles and gallery alt text.
   * @default the shot's `id`
   */
  title?: string;
  /**
   * Caption under the image in the README table and the portfolio gallery.
   * @default the shot's `title`
   */
  caption?: string;
  /**
   * Alt text.
   * @default the app name and the title, as `<name>: <title>`
   */
  alt?: string;
  /** Keys to press: plain text is typed, names in braces are keys (`{Tab}`, `{Down}`, `{Enter}`, `{C-c}`). */
  keys?: Keys;
  /** Or your own steps with the session. Use `keys` or `nav`, not both. */
  nav?: TtyNavFn;
  /** Text on screen to wait for after the keys: a substring or a RegExp. */
  waitFor?: string | RegExp;
  /**
   * Extra settle time after `waitFor`, in milliseconds.
   * @default `0`
   */
  delayMs?: number;
  /**
   * Start a fresh app process (and run `setup` again) before this shot.
   * @default `false`
   */
  restart?: boolean;
}

/** A shot in image mode: a PNG you already have. */
export interface ImageShot {
  /** File name stem and `{id}` token. Letters, digits, `-` and `_`. */
  id: string;
  /**
   * Human name, used in frame titles and gallery alt text.
   * @default the shot's `id`
   */
  title?: string;
  /**
   * Caption under the image in the README table and the portfolio gallery.
   * @default the shot's `title`
   */
  caption?: string;
  /**
   * Alt text.
   * @default the app name and the title, as `<name>: <title>`
   */
  alt?: string;
  /**
   * The image, relative to `target.dir`: a PNG, or any format sharp reads (JPEG, WebP, GIF, AVIF, TIFF), which is
   * converted to PNG. `{lang}`, `{id}` and `{slug}` are replaced. It may not be absolute, contain `..` or reach
   * outside `target.dir` through a symlink.
   */
  src: string;
}

/** One step of a clip's timeline. Steps run on the clip's frame clock, so a key's effect shows from the next frame. */
export type ClipStep =
  /** Keys to press, like a shot's `keys`. */
  | { keys: Keys }
  /** Text typed literally (no `{Key}` names), all at once or one character every `delayMs`. */
  | { type: string; delayMs?: number }
  /** Wait until this text is on screen (a substring or a RegExp), bounded by `timeouts.shotMs`. */
  | { waitFor: string | RegExp }
  /** Pause, in milliseconds, rounded to whole frames. */
  | { sleep: number };

/** A clip file format. */
export type ClipFormat = 'webp' | 'gif' | 'mp4';

/** A short animated recording of a terminal app, written by `showcase record`. Each clip starts a fresh app. */
export interface Clip {
  /** File name stem and `{id}` token. Letters, digits, `-` and `_`; must not repeat a shot id. */
  id: string;
  /**
   * Human name, used in the frame title.
   * @default the clip's `id`
   */
  title?: string;
  /**
   * Caption under the clip in the README table.
   * @default the clip's `title`
   */
  caption?: string;
  /**
   * Alt text.
   * @default the app name and the title, as `<name>: <title>`
   */
  alt?: string;
  /** The timeline, run once the app is ready and `setup` has run. */
  steps: ClipStep[];
  /**
   * Frames per second, 1 to 50.
   * @default `10`
   */
  fps?: number;
  /**
   * Upper bound on the clip length in milliseconds.
   * @default `60000`
   */
  durationMs?: number;
  /**
   * Upper bound on the frames, counted after unchanged frames merge (like `RecordedClip.frames`). Each distinct frame
   * stays in memory until the clip is encoded. When a recording reaches it, the kit warns, stops recording and
   * writes the frames so far.
   * @default `300`
   */
  maxFrames?: number;
  /**
   * How long to keep recording after the last step, in milliseconds.
   * @default `1500`
   */
  tailMs?: number;
  /**
   * Formats to write. `'mp4'` needs `ffmpeg` on PATH.
   * @default `['webp', 'gif']`
   */
  formats?: ClipFormat[];
}

/** A web app the kit opens in its own headless Chromium, starting it first if needed. */
export interface UrlTarget {
  /** Capture the app in the kit's own headless Chromium. */
  mode: 'url';
  /** The app's URL. `nav` paths that start with `/` resolve under its path: it is the app's base directory. */
  url: string;
  /** Shell command that starts the app (for example `pnpm dev:web`). Omit if it is already running. */
  start?: string;
  /**
   * Working directory for `start`, relative to the config root.
   * @default the config root
   */
  cwd?: string;
  /** Extra environment for `start`. */
  env?: Record<string, string>;
  /**
   * How long to wait for `url` to answer after `start`, in milliseconds.
   * @default `60000`
   */
  readyTimeoutMs?: number;
  /**
   * Use an app that already answers on `url` instead of starting a second copy.
   * @default `true`
   */
  reuseExisting?: boolean;
  /**
   * What a page load waits for before the kit goes on: the first load, `freeze.reloadPerShot` and each shot's `nav`
   * `goto`. `'load'` waits for the `load` event, `'domcontentloaded'` for the document to be parsed and `'commit'` only
   * for the response to arrive. Pick an earlier event than `load` for a page whose `load` is late or never fires (a
   * long-polling widget, a held third-party frame, a Chromium headless shell hang). The `ready` selector and a shot's
   * `waitFor` still run after it, so with `'commit'` set `ready` to something the page renders. After `setup` the kit
   * waits for `load` (`'domcontentloaded'` with either of the other two). Before every shot it waits for the page's web
   * fonts: at most 3 s, unless this is `'load'`.
   * @default `'load'`
   */
  waitUntil?: 'load' | 'domcontentloaded' | 'commit';
}

/** A running Chromium based app the kit attaches to over the DevTools Protocol. */
export interface CdpTarget {
  /** Attach to a running Chromium based app (Electron, or WebView2 on Windows) over the DevTools Protocol. */
  mode: 'cdp';
  /**
   * The app's remote debugging endpoint.
   * @default `'http://127.0.0.1:9222'`
   */
  cdpUrl?: string;
  /**
   * Picks the page to capture: a substring of its URL, or a RegExp.
   * @default the first page that is not a devtools page
   */
  pageMatch?: string | RegExp;
  /**
   * What the kit waits for when it loads the attached page. Attaching loads nothing: this applies to the reload `freeze`
   * needs, to `freeze.reloadPerShot` and to each shot's `nav` `goto`. `'load'` waits for the `load` event,
   * `'domcontentloaded'` for the document to be parsed and `'commit'` only for the response to arrive. Pick an earlier
   * event than `load` for a page whose `load` is late or never fires (a long-polling widget, a held third-party frame).
   * The `ready` selector and a shot's `waitFor` still run after it, so with `'commit'` set `ready` to something the page
   * renders. After `setup` the kit waits for `load` (`'domcontentloaded'` with either of the other two). Before every
   * shot it waits for the page's web fonts: at most 3 s, unless this is `'load'`.
   * @default `'load'`
   */
  waitUntil?: 'load' | 'domcontentloaded' | 'commit';
  /** Shell command that launches the app with remote debugging on. Omit if it is already running. */
  start?: string;
  /**
   * Working directory for `start`, relative to the config root.
   * @default the config root
   */
  cwd?: string;
  /** Extra environment for `start`. */
  env?: Record<string, string>;
  /**
   * How long to wait for the CDP endpoint to answer after `start`, in milliseconds.
   * @default `60000`
   */
  readyTimeoutMs?: number;
}

/** Runs a terminal app in a pseudo terminal and captures its screen. Needs `@lydell/node-pty` (or `node-pty`). */
export interface TtyTarget {
  /** Run a terminal app in a pseudo terminal. */
  mode: 'tty';
  /** Command to run: a string goes through the shell like `start`; an array `[file, ...args]` is spawned directly. */
  command: string | [file: string, ...args: string[]];
  /**
   * Working directory, relative to the config root.
   * @default the config root
   */
  cwd?: string;
  /** Extra environment. A function gets the language, for apps that take their locale from an env var. */
  env?: Record<string, string> | ((ctx: { lang: string }) => Record<string, string>);
  /**
   * Which of your environment variables the app inherits. `true`: all but CI and terminal hints. `false` or `[]`:
   * only what the platform needs to start a program (PATH; on Windows also PATHEXT, SystemRoot, ComSpec). An array
   * of names: those as well.
   * @default `true`
   */
  inheritEnv?: boolean | string[];
  /**
   * Terminal width in columns, 10 to 500.
   * @default `120`
   */
  cols?: number;
  /**
   * Terminal height in rows, 5 to 200.
   * @default `32`
   */
  rows?: number;
  /**
   * Key sent to quit before the process tree is killed, parsed like `keys`. `false` just kills.
   * @default `'q'`
   */
  quitKey?: string | false;
  /**
   * Grace after `ready`, before `setup` and the first key, for apps that enter raw mode after drawing, in
   * milliseconds.
   * @default `300`
   */
  inputDelayMs?: number;
  /**
   * How long to wait for the `ready` text, in milliseconds.
   * @default `30000`
   */
  readyTimeoutMs?: number;
}

/** Existing images instead of a live app: the kit copies them and frames them, and opens no browser to capture. */
export interface ImageTarget {
  /** Take the shots from images you already have (a native game, an emulator, a design export). */
  mode: 'image';
  /** Folder the shots' `src` paths are relative to, relative to the config root. */
  dir: string;
  /**
   * Shell command that makes the images (for example `python tools/shots.py`). It runs before every capture,
   * must exit by itself, and a non-zero exit fails the capture.
   */
  run?: string;
  /**
   * Working directory for `run`, relative to the config root.
   * @default the config root
   */
  cwd?: string;
  /** Extra environment for `run`. */
  env?: Record<string, string>;
  /**
   * How long `run` may take, in milliseconds, before it is stopped and the capture fails.
   * @default `120000`
   */
  runTimeoutMs?: number;
}

/**
 * How to reach the app, told apart by `mode`. A new mode arrives in a minor release, so a `switch` over `mode` needs
 * a `default` branch.
 */
export type Target = UrlTarget | CdpTarget | TtyTarget | ImageTarget;
/** The targets captured in a browser page. */
export type WebTarget = UrlTarget | CdpTarget;
/** The target modes: `'url'`, `'cdp'`, `'tty'` or `'image'`. */
export type Mode = Target['mode'];

/** What `setup` receives in url and cdp mode. */
export interface SetupContext {
  page: Page;
  context: BrowserContext;
  lang: string;
  mode: WebTarget['mode'];
  config: ResolvedWebConfig;
}

/** What `setup` receives in tty mode. */
export interface TtySetupContext {
  tty: TtySession;
  lang: string;
  mode: 'tty';
  config: ResolvedTtyConfig;
}

/** What a frame or the hero sits on. */
export type Background =
  /** A CSS color, the same as `{ type: 'solid', color }`. */
  | string
  /** One CSS color. */
  | { type: 'solid'; color: string }
  /** A linear gradient between two CSS colors. */
  | {
      type: 'gradient';
      from: string;
      to: string;
      /**
       * Angle in degrees, -360 to 360.
       * @default `135`
       */
      angle?: number;
    }
  /** No background: the space around the window stays transparent. */
  | { type: 'transparent' }
  /** A mesh gradient: the first color underneath, each other color glowing from its own corner. */
  | {
      type: 'mesh';
      /** Two to five CSS colors: the base, then the top left, top right, bottom right and bottom left glows. */
      colors: string[];
    }
  /** A subtle grid of dots on one CSS color. */
  | {
      type: 'dots';
      /** The color under the dots. */
      color: string;
      /**
       * The dot color. Pick a dark one on a light `color`.
       * @default `'rgba(255,255,255,0.14)'`
       */
      dot?: string;
      /**
       * Distance between dots in CSS pixels, 8 to 96.
       * @default `24`
       */
      spacing?: number;
    }
  /** A linear gradient with a film grain on top, the same on every run. */
  | {
      type: 'noise';
      from: string;
      to: string;
      /**
       * Angle in degrees, -360 to 360.
       * @default `135`
       */
      angle?: number;
      /**
       * How strong the grain is, 0 to 1.
       * @default `0.2`
       */
      amount?: number;
    };

/**
 * The window chrome around a capture. `window` reads as macOS, `windows` as Windows 11, `browser` as a browser
 * with an address bar, and `terminal` as a terminal emulator.
 */
export type FrameStyle = 'window' | 'minimal' | 'none' | 'browser' | 'windows' | 'terminal';

/** How a capture is framed for the README, the portfolio, the hero and clips. */
export interface FrameOptions {
  /**
   * `window`: title bar with traffic lights. `minimal`: thin bar. `none`: just the rounded screenshot. `browser`: a
   * browser toolbar with the `address` in its address bar (url and cdp mode). `windows`: a Windows title bar, the
   * title on the left and the caption buttons on the right. `terminal`: a terminal emulator's bar, a tab with the
   * title in a monospace font; in tty mode it takes the terminal's background, so bar and screen read as one.
   * @default `'window'`
   */
  style?: FrameStyle;
  /**
   * Title bar colors.
   * @default `'dark'`
   */
  theme?: 'light' | 'dark';
  /**
   * Title bar text. Tokens: `{name}`, `{title}`, `{id}`, `{lang}`. `false` hides it.
   * @default `'{name}'`
   */
  title?: string | false;
  /**
   * Address bar text for `style: 'browser'`. Tokens: `{url}`, `{name}`, `{title}`, `{id}`, `{lang}`. `{url}` is the
   * page the shot visits without `http://` or `https://`: the target url, resolved with the shot's `nav` when that is
   * a path or URL. In cdp mode the page is not known when framing, so write the text without `{url}`.
   * @default `'{url}'`
   */
  address?: string;
  /**
   * What the window sits on.
   * @default `{ type: 'gradient', from: '#0f766e', to: '#1e1b4b', angle: 135 }`
   */
  background?: Background;
  /**
   * Space around the window, in CSS pixels.
   * @default `72`
   */
  padding?: number;
  /**
   * Window corner radius, in CSS pixels.
   * @default `14`
   */
  radius?: number;
  /**
   * Soft drop shadow under the window.
   * @default `true`
   */
  shadow?: boolean;
  /**
   * WebP quality, 1 to 100.
   * @default `90`
   */
  quality?: number;
  /** Downscale README images wider than this many pixels. */
  maxWidth?: number;
}

/** Fixed-size images for a portfolio site, a thumbnail and a gallery JSON. */
export interface PortfolioOutput {
  /** Output directory. Token: `{slug}`. */
  dir: string;
  /**
   * Exact output size in pixels, 16 to 8192 a side.
   * @default `[1920, 1080]`
   */
  size?: [number, number];
  /**
   * Image format.
   * @default `'webp'`
   */
  format?: 'webp' | 'png';
  /**
   * WebP quality, 1 to 100.
   * @default `90`
   */
  quality?: number;
  /**
   * Shot id copied to `thumbnail.<format>`.
   * @default the first shot
   */
  thumbnail?: string;
  /**
   * Which language to export.
   * @default the first of `langs`
   */
  lang?: string;
  /**
   * URL prefix used for `src` in `showcase.gallery.json`. Token: `{slug}`.
   * @default `'/projects/{slug}'`
   */
  publicPath?: string;
  /**
   * Minimum space around the window, in output pixels.
   * @default `96`
   */
  padding?: number;
  /**
   * Where to write the gallery JSON, relative to the config root (token `{slug}`, must end in `.json`), or `false`
   * to skip it.
   * @default `showcase.gallery.json` in `dir`
   */
  gallery?: string | false;
}

/** Where each kind of file is written, relative to the config root. */
export interface Outputs {
  /**
   * Raw capture path (PNG). Tokens: `{lang}`, `{id}`, `{slug}`.
   * @default `'showcase-out/raw/{lang}/{id}.png'`
   */
  raw?: string;
  /**
   * Framed README image path (`.webp` or `.png`). Tokens: `{lang}`, `{id}`, `{slug}`. `false` skips the README
   * images, for configs that only export a portfolio (which renders from the raw captures).
   * @default `'assets/showcase/{lang}/{id}.webp'`
   */
  readme?: string | false;
  /** Portfolio export: fixed-size images, a thumbnail and a gallery JSON. Off unless set. */
  portfolio?: PortfolioOutput;
  /**
   * Clip path, ending in `.{ext}`. Tokens: `{lang}`, `{id}`, `{slug}`, `{ext}`.
   * @default `'assets/showcase/{lang}/{id}.{ext}'`
   */
  clips?: string;
}

/**
 * How the hero banner is composed.
 *
 * - `stack`: text on the left, one to three windows stacked and tilted on the right.
 * - `spotlight`: text on the left, one large straight window running off the right and bottom edges.
 * - `split`: text on the left, one window turned in perspective on the right.
 * - `row`: text centered at the top, one to four windows side by side under it.
 * - `mosaic`: text on the left, a tilted wall of one to four windows, repeated, filling the right.
 * - `centered`: text first, centered, with one window rising from the bottom edge.
 */
export type HeroLayout = 'stack' | 'spotlight' | 'split' | 'row' | 'mosaic' | 'centered';

/** The README banner that `showcase hero` renders. */
export interface HeroOptions {
  /**
   * How the banner is composed: `stack`, `spotlight`, `split`, `row`, `mosaic` or `centered`.
   * @default `'stack'`
   */
  layout?: HeroLayout;
  /** Line under the name. */
  tagline?: string;
  /** Logo image (PNG, SVG, WebP or JPEG), relative to the config root. */
  logo?: string;
  /**
   * Shot ids to show, back to front: one to three for `stack`, one to four for `row` and `mosaic`, one for the others.
   * @default as many of the first shots as the layout shows
   */
  shots?: string[];
  /**
   * Which language's captures to use.
   * @default the first of `langs`
   */
  lang?: string;
  /**
   * Output path (`.webp` or `.png`). Tokens: `{lang}`, `{slug}`.
   * @default `'assets/showcase/hero.webp'`
   */
  output?: string;
  /**
   * Exact output size in pixels, 320 to 8192 a side. The default is the GitHub social preview size.
   * @default `[1280, 640]`
   */
  size?: [number, number];
  /**
   * What the banner sits on, in the same forms as `frame.background`.
   * @default the frame's `background`
   */
  background?: Background;
  /**
   * Text color scheme: `'dark'` draws light text, `'light'` dark text.
   * @default the frame's `theme`
   */
  theme?: 'light' | 'dark';
  /**
   * WebP quality, 1 to 100.
   * @default `90`
   */
  quality?: number;
}

/** Which Chromium the kit launches, and how. */
export interface BrowserOptions {
  /** A Playwright channel such as `chrome` or `msedge`, to use an installed browser instead of a downloaded one. */
  channel?: string;
  /** Path to a Chromium based browser to launch instead of the downloaded Chromium. */
  executablePath?: string;
  /**
   * Run the browser without a window.
   * @default `true`
   */
  headless?: boolean;
  /** Extra command line arguments for the browser. */
  args?: string[];
}

/** How long to wait, in milliseconds. */
export interface Timeouts {
  /**
   * Wait for the `ready` selector, in milliseconds. Not used in tty mode (see `target.readyTimeoutMs`).
   * @default `30000`
   */
  readyMs?: number;
  /**
   * Navigation and `waitFor` per shot, in milliseconds. In tty mode it bounds each `waitFor` and clip `waitFor` step.
   * @default `15000`
   */
  shotMs?: number;
  /**
   * Best-effort network idle wait, in milliseconds; a busy dev server only costs this much. Not used in tty mode.
   * @default `3000`
   */
  networkIdleMs?: number;
}

/** Settings shared by every mode. */
export interface CommonConfig {
  /** App name, used in frame titles and alt text. */
  name: string;
  /**
   * Used for the `{slug}` token. Letters, digits, `-` and `_`.
   * @default the `name`, lowercased, with dashes for everything else
   */
  slug?: string;
  /**
   * Base directory for relative paths, itself relative to the config file's directory.
   * @default the config file's directory
   */
  root?: string;
  /**
   * Device pixels per CSS pixel, 0.25 to 4: every image is this many times its CSS pixel size.
   * @default `2`
   */
  deviceScaleFactor?: number;
  /**
   * Languages to capture, in order. Each gets its own `setup` run.
   * @default `['en']`
   */
  langs?: string[];
  /** The window frame around the README images. Portfolio images, the hero and clips use the same look. */
  frame?: FrameOptions;
  /** Where the files go. */
  outputs?: Outputs;
  /** Banner image for the top of a README: logo, name, tagline and framed shots, in one of several layouts. */
  hero?: HeroOptions;
  /** The Chromium that captures web apps, renders terminal screens and draws frames. */
  browser?: BrowserOptions;
  /** How long to wait for the app and for each shot. */
  timeouts?: Timeouts;
}

/** Which requests the page may make: local ones only, or local ones plus the URLs in `allow`. */
export type FreezeNetwork =
  /** Block every http(s) and ws(s) request to a host other than loopback and the target's own host. */
  | 'local-only'
  /** The same, but also let through requests that match one of these URLs. */
  | {
      /**
       * URLs to let through: a scheme (`http://`, `https://`, `ws://` or `wss://`), a host, an optional port and an
       * optional path, without user info, query or fragment. A request matches when its scheme, host and port are the
       * same and its path is the entry's path or continues it after a `/`. A path-scoped entry never matches a path
       * with an encoded slash or backslash (`%2f`, `%5c`), an encoded percent sign (`%25`) or a `;`, which a server
       * could read as a path outside the entry's. Entries are strings only, never `RegExp`s.
       */
      allow: string[];
    };

/**
 * Settings that make url and cdp captures repeatable, applied before `setup` (which stays the escape hatch). Every
 * key is off unless set, and an unset `freeze` changes nothing.
 */
export interface FreezeOptions {
  /**
   * The instant `Date.now()` and `new Date()` return, on every page load: a `Date`, an ISO date string or
   * milliseconds since the epoch. Timers keep running; only the clock stands still.
   */
  time?: Date | string | number;
  /** IANA time zone the page sees, such as `'UTC'` or `'Europe/Warsaw'`. */
  timezone?: string;
  /**
   * `'local-only'` blocks http(s) and ws(s) requests to any host other than loopback (`localhost`, `127.x.x.x`,
   * `[::1]`) and the target's own host: the page's requests and every redirect hop, its WebSockets and
   * `WebSocketStream`s, the http(s) requests of its frames (cross-origin ones too, also when the browser runs them in a
   * process of their own) and its dedicated and nested workers, and of shared workers that start during the capture; url mode also turns service workers off. `{ allow }` also lets through requests to
   * the hosts and paths it lists. Not covered: workers' WebSockets and `WebSocketStream`s, popups (not guaranteed),
   * workers whose script is not an http(s) URL (`blob:`, `data:`, `file:`, an app's own protocol), WebRTC,
   * WebTransport and the browser's own DNS prefetching; in cdp mode also the app's other windows, anything already
   * running when the kit attached, service workers, Electron's main process and `<webview>` guest pages.
   */
  network?: FreezeNetwork;
  /** The user agent the page sees, in `navigator.userAgent` and in request headers. */
  userAgent?: string;
  /**
   * `localStorage` entries written in the top frame before the app's scripts run, on every page load. `{lang}` in a
   * value becomes the language.
   */
  localStorage?: Record<string, string>;
  /**
   * Where the pointer rests before every shot, so nothing shows a hover state: `'parked'` is the bottom right corner
   * of the viewport, or give CSS pixel coordinates.
   */
  pointer?:
    /** The bottom right corner of the viewport. */
    | 'parked'
    /** A point in CSS pixels, inside the viewport. */
    | {
        /** CSS pixels from the left edge. */
        x: number;
        /** CSS pixels from the top edge. */
        y: number;
      };
  /**
   * Seed for `Math.random`, so it returns the same sequence on every page load. Opt in: an app that builds ids from
   * `Math.random` can then repeat an id it already handed out. `crypto` is not touched.
   */
  random?: number;
  /**
   * Reload the page before every shot, so each starts from a fresh load instead of where the last one ended. Off
   * unless `true`.
   */
  reloadPerShot?: boolean;
}

/** A web app captured in a browser page: `mode: 'url'` or `mode: 'cdp'`. */
export interface WebConfig extends CommonConfig {
  /** How to reach the app: `mode: 'url'` or `mode: 'cdp'`. */
  target: WebTarget;
  /** Selector that exists once the app has booted. */
  ready?: string;
  /**
   * CSS pixel size of every capture.
   * @default `{ width: 1440, height: 900 }`
   */
  viewport?: {
    /** Width in CSS pixels, 16 to 8192. */
    width: number;
    /** Height in CSS pixels, 16 to 8192. */
    height: number;
  };
  /**
   * The `prefers-color-scheme` the page sees.
   * @default `'dark'`
   */
  colorScheme?: 'light' | 'dark' | 'no-preference';
  /** Extra CSS injected before each shot, for example to hide dev overlays. */
  css?: string;
  /** Pin the clock, time zone, network, user agent, storage, pointer and randomness, before `setup` runs. */
  freeze?: FreezeOptions;
  /** Runs once per language after the app is ready: seed fixtures, switch locale, dismiss dialogs. */
  setup?: (ctx: SetupContext) => Promise<void> | void;
  /** The views to capture, in order. */
  shots: Shot[];
}

/** A terminal app captured from a pseudo terminal: `mode: 'tty'`. */
export interface TtyConfig extends CommonConfig {
  /** How to run the app: `mode: 'tty'`. */
  target: TtyTarget;
  /** Text on screen once the app has drawn: a substring or a RegExp. */
  ready?: string | RegExp;
  /** How the terminal looks: theme, font, line height, padding, cursor. */
  terminal?: TerminalOptions;
  /** Runs in each new app process once it is ready, before its first shot or clip. */
  setup?: (ctx: TtySetupContext) => Promise<void> | void;
  /** The screens to capture, in order, in one app process per language. */
  shots: TtyShot[];
  /** Animated recordings, written by `showcase record` (and `showcase all`). */
  clips?: Clip[];
}

/** Existing images framed without a live app: `mode: 'image'`. */
export interface ImageConfig extends CommonConfig {
  /** Where the images are: `mode: 'image'`. */
  target: ImageTarget;
  /** The images to frame, in order. */
  shots: ImageShot[];
}

/**
 * The config a `showcase.config.*` file exports. Without a type argument it is the web config, as before tty mode;
 * `defineConfig` picks the right one from `target.mode`.
 */
export type ShowcaseConfig<M extends Mode = WebTarget['mode']> = M extends 'tty'
  ? TtyConfig
  : M extends 'image'
    ? ImageConfig
    : WebConfig;

/** A web shot with its defaults filled in. */
export interface ResolvedWebShot extends Shot {
  title: string;
  alt: string;
  delayMs: number;
}

/** A tty shot with its defaults filled in. */
export interface ResolvedTtyShot extends TtyShot {
  title: string;
  alt: string;
  delayMs: number;
  restart: boolean;
}

/** An image shot with its defaults filled in. */
export interface ResolvedImageShot extends ImageShot {
  title: string;
  alt: string;
  delayMs: number;
}

/** A clip with its defaults filled in. */
export interface ResolvedClip {
  id: string;
  title: string;
  caption: string | undefined;
  alt: string;
  steps: ClipStep[];
  fps: number;
  /** `undefined` means the default, `DEFAULT_CLIP_DURATION_MS`. */
  durationMs: number | undefined;
  /** `undefined` means the default, `DEFAULT_MAX_FRAMES` (300). */
  maxFrames?: number;
  tailMs: number;
  formats: ClipFormat[];
}

/** A shot of any kind. Frames, the portfolio, the hero and the README only read `id`, `title`, `alt`, `caption`. */
export type ResolvedShot = ResolvedWebShot | ResolvedTtyShot | ResolvedImageShot;

/** A background in its object form, with `angle` filled in. */
export type ResolvedBackground =
  | { type: 'solid'; color: string }
  | { type: 'gradient'; from: string; to: string; angle: number }
  | { type: 'transparent' }
  | { type: 'mesh'; colors: string[] }
  | { type: 'dots'; color: string; dot: string; spacing: number }
  | { type: 'noise'; from: string; to: string; angle: number; amount: number };

/** `frame` with every default filled in. */
export interface ResolvedFrame {
  style: FrameStyle;
  theme: 'light' | 'dark';
  title: string | false;
  address: string;
  background: ResolvedBackground;
  padding: number;
  radius: number;
  shadow: boolean;
  quality: number;
  maxWidth: number | undefined;
}

/** `outputs.portfolio` with every default filled in. */
export interface ResolvedPortfolio {
  dir: string;
  size: [number, number];
  format: 'webp' | 'png';
  quality: number;
  thumbnail: string;
  lang: string;
  publicPath: string;
  padding: number;
  /** Gallery JSON path template relative to the root, or false to skip it. */
  gallery: string | false;
}

/** `hero` with every default filled in. */
export interface ResolvedHero {
  layout: HeroLayout;
  tagline: string | undefined;
  logo: string | undefined;
  shots: string[];
  lang: string;
  output: string;
  size: [number, number];
  background: ResolvedBackground;
  theme: 'light' | 'dark';
  quality: number;
}

/** A tty target with every default filled in and `cwd` absolute. */
export interface ResolvedTtyTarget {
  mode: 'tty';
  command: string | [file: string, ...args: string[]];
  /** Absolute. */
  cwd: string;
  env: TtyTarget['env'];
  inheritEnv: boolean | string[];
  cols: number;
  rows: number;
  quitKey: string | false;
  inputDelayMs: number;
  readyTimeoutMs: number;
}

/** An image target with every default filled in; `dir` and `cwd` are absolute. */
export interface ResolvedImageTarget {
  mode: 'image';
  /** Absolute. */
  dir: string;
  run: string | undefined;
  /** Absolute. */
  cwd: string;
  env: Record<string, string> | undefined;
  runTimeoutMs: number;
}

interface ResolvedCommon {
  name: string;
  slug: string;
  root: string;
  deviceScaleFactor: number;
  langs: string[];
  frame: ResolvedFrame;
  outputs: { raw: string; readme: string | false; portfolio: ResolvedPortfolio | undefined; clips: string };
  hero: ResolvedHero;
  browser: BrowserOptions;
  timeouts: Required<Timeouts>;
}

/** A url or cdp mode config with every default filled in. */
export interface ResolvedWebConfig extends ResolvedCommon {
  target: WebTarget & { readyTimeoutMs: number; waitUntil: NonNullable<WebTarget['waitUntil']> };
  ready: string | undefined;
  viewport: { width: number; height: number };
  colorScheme: 'light' | 'dark' | 'no-preference';
  css: string | undefined;
  /** `undefined` when the config does not set `freeze`. */
  freeze: ResolvedFreeze | undefined;
  setup: WebConfig['setup'];
  shots: ResolvedWebShot[];
}

/** `freeze` checked: `time` in epoch milliseconds, `network` as the allow URLs, `pointer` as coordinates. */
export interface ResolvedFreeze {
  time: number | undefined;
  timezone: string | undefined;
  /** `undefined`: no blocking. An array: block all but local requests and these allow URLs (empty for local-only). */
  network: string[] | undefined;
  userAgent: string | undefined;
  localStorage: Record<string, string> | undefined;
  pointer: { x: number; y: number } | undefined;
  random: number | undefined;
  reloadPerShot: boolean;
}

/** A tty mode config with every default filled in. */
export interface ResolvedTtyConfig extends ResolvedCommon {
  target: ResolvedTtyTarget;
  ready: string | RegExp | undefined;
  terminal: ResolvedTerminalOptions;
  setup: TtyConfig['setup'];
  shots: ResolvedTtyShot[];
  clips: ResolvedClip[];
}

/** An image mode config with every default filled in. */
export interface ResolvedImageConfig extends ResolvedCommon {
  target: ResolvedImageTarget;
  shots: ResolvedImageShot[];
}

/** A validated config with every default filled in: the web, tty or image kind, told apart by `target.mode`. */
export type ResolvedConfig = ResolvedWebConfig | ResolvedTtyConfig | ResolvedImageConfig;
