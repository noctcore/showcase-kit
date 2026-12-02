// The public surface of @noctcore/showcase-kit. Every export is named here on purpose: anything not listed is
// internal and may change in any release. test/api-surface.test.ts pins this list and each export's tier
// (stable, or experimental with an `@experimental` JSDoc tag).
export { capture, type CaptureOptions, type CaptureResult, type CapturedFile } from './capture.js';
export { defineConfig } from './config/define.js';
export { CONFIG_NAMES, findConfigFile, loadConfig } from './config/load.js';
export { isImageConfig, isTtyConfig, resolveConfig } from './config/resolve.js';
export { encodeAnimation, type AnimationFormat, type AnimationFrame, type EncodeOptions } from './encode.js';
export { ConfigError, ShowcaseError } from './errors.js';
export { frame, type FramedFile, type FrameRunOptions } from './frame/index.js';
export { hero } from './hero.js';
export { encodeIcns, encodeIco, generateIcons, ICON_PRESETS, type IconPreset } from './icons.js';
export { init, starterConfig } from './init.js';
export { exportPortfolio, GALLERY_FILE, type GalleryItem, type PortfolioResult } from './portfolio.js';
export { readmeSnippet, type ReadmeLayout, type ReadmeOptions } from './readme.js';
export { record, type RecordedClip, type RecordedFile, type RecordOptions } from './record.js';
// Config input types, and the resolved configs that resolveConfig and loadConfig return.
export type {
  Background,
  BrowserOptions,
  CdpTarget,
  Clip,
  ClipFormat,
  ClipStep,
  CommonConfig,
  FrameOptions,
  FrameStyle,
  FreezeNetwork,
  FreezeOptions,
  HeroLayout,
  HeroOptions,
  ImageConfig,
  ImageShot,
  ImageTarget,
  Mode,
  Nav,
  NavFn,
  Outputs,
  PortfolioOutput,
  ResolvedConfig,
  ResolvedImageConfig,
  ResolvedTtyConfig,
  ResolvedWebConfig,
  SetupContext,
  Shot,
  ShowcaseConfig,
  Target,
  Timeouts,
  TtyConfig,
  TtyNavFn,
  TtySetupContext,
  TtyShot,
  TtyTarget,
  UrlTarget,
  WebConfig,
  WebTarget,
} from './config/types.js';
// The terminal session a tty config's `setup` and `nav` receive, and the terminal look it configures.
export type { Keys, TerminalOptions, TerminalTheme, TtyScreen, TtySession } from './tty/types.js';
// The terminal engine, for scripts of your own. Experimental: it may change in a minor release.
export type { OpenTtySession, RenderTtyScreen, ResolvedTerminalOptions, TtySessionOptions } from './tty/types.js';
export {
  DARK_THEME,
  LIGHT_THEME,
  openTtySession,
  parseKeys,
  renderTtyScreen,
  resolveTerminalOptions,
  TERMINAL_DEFAULTS,
} from './tty/index.js';
