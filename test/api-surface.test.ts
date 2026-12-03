import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as runtime from '../src/index.js';

// The public surface of the package, pinned. A change here is a change to what consumers can import: adding a name is
// a minor, removing or renaming one is breaking. Update this list on purpose, together with a changeset.
//
// Tiers: `stable` is covered by semver. `experimental` is exported for scripts of your own but may change in a minor;
// its declaration carries an `@experimental` JSDoc tag.
const SURFACE: Record<string, { runtime: boolean; tier: 'stable' | 'experimental' }> = {
  // Config
  CONFIG_NAMES: { runtime: true, tier: 'stable' },
  defineConfig: { runtime: true, tier: 'stable' },
  findConfigFile: { runtime: true, tier: 'stable' },
  init: { runtime: true, tier: 'stable' },
  isImageConfig: { runtime: true, tier: 'stable' },
  isTtyConfig: { runtime: true, tier: 'stable' },
  loadConfig: { runtime: true, tier: 'stable' },
  resolveConfig: { runtime: true, tier: 'stable' },
  starterConfig: { runtime: true, tier: 'stable' },
  // Pipeline
  capture: { runtime: true, tier: 'stable' },
  CaptureOptions: { runtime: false, tier: 'stable' },
  CaptureResult: { runtime: false, tier: 'stable' },
  CapturedFile: { runtime: false, tier: 'stable' },
  frame: { runtime: true, tier: 'stable' },
  FramedFile: { runtime: false, tier: 'stable' },
  FrameRunOptions: { runtime: false, tier: 'stable' },
  record: { runtime: true, tier: 'stable' },
  RecordedClip: { runtime: false, tier: 'stable' },
  RecordedFile: { runtime: false, tier: 'stable' },
  RecordOptions: { runtime: false, tier: 'stable' },
  // Outputs
  exportPortfolio: { runtime: true, tier: 'stable' },
  GALLERY_FILE: { runtime: true, tier: 'stable' },
  GalleryItem: { runtime: false, tier: 'stable' },
  PortfolioResult: { runtime: false, tier: 'stable' },
  readmeSnippet: { runtime: true, tier: 'stable' },
  ReadmeLayout: { runtime: false, tier: 'stable' },
  ReadmeOptions: { runtime: false, tier: 'stable' },
  hero: { runtime: true, tier: 'stable' },
  encodeIcns: { runtime: true, tier: 'stable' },
  encodeIco: { runtime: true, tier: 'stable' },
  generateIcons: { runtime: true, tier: 'stable' },
  ICON_PRESETS: { runtime: true, tier: 'stable' },
  IconPreset: { runtime: false, tier: 'stable' },
  // Encoding
  encodeAnimation: { runtime: true, tier: 'stable' },
  AnimationFormat: { runtime: false, tier: 'stable' },
  AnimationFrame: { runtime: false, tier: 'stable' },
  EncodeOptions: { runtime: false, tier: 'stable' },
  // Errors
  ConfigError: { runtime: true, tier: 'stable' },
  ShowcaseError: { runtime: true, tier: 'stable' },
  // Config input types
  Background: { runtime: false, tier: 'stable' },
  BrowserOptions: { runtime: false, tier: 'stable' },
  CdpTarget: { runtime: false, tier: 'stable' },
  Clip: { runtime: false, tier: 'stable' },
  ClipFormat: { runtime: false, tier: 'stable' },
  ClipStep: { runtime: false, tier: 'stable' },
  CommonConfig: { runtime: false, tier: 'stable' },
  FrameOptions: { runtime: false, tier: 'stable' },
  FrameStyle: { runtime: false, tier: 'stable' },
  FreezeNetwork: { runtime: false, tier: 'stable' },
  FreezeOptions: { runtime: false, tier: 'stable' },
  HeroLayout: { runtime: false, tier: 'stable' },
  HeroOptions: { runtime: false, tier: 'stable' },
  ImageConfig: { runtime: false, tier: 'stable' },
  ImageShot: { runtime: false, tier: 'stable' },
  ImageTarget: { runtime: false, tier: 'stable' },
  Mode: { runtime: false, tier: 'stable' },
  Nav: { runtime: false, tier: 'stable' },
  NavFn: { runtime: false, tier: 'stable' },
  Outputs: { runtime: false, tier: 'stable' },
  PortfolioOutput: { runtime: false, tier: 'stable' },
  SetupContext: { runtime: false, tier: 'stable' },
  Shot: { runtime: false, tier: 'stable' },
  ShowcaseConfig: { runtime: false, tier: 'stable' },
  Target: { runtime: false, tier: 'stable' },
  Timeouts: { runtime: false, tier: 'stable' },
  TtyConfig: { runtime: false, tier: 'stable' },
  TtyNavFn: { runtime: false, tier: 'stable' },
  TtySetupContext: { runtime: false, tier: 'stable' },
  TtyShot: { runtime: false, tier: 'stable' },
  TtyTarget: { runtime: false, tier: 'stable' },
  UrlTarget: { runtime: false, tier: 'stable' },
  WebConfig: { runtime: false, tier: 'stable' },
  WebTarget: { runtime: false, tier: 'stable' },
  // Resolved configs: what resolveConfig and loadConfig return, and what the type guards narrow to
  ResolvedConfig: { runtime: false, tier: 'stable' },
  ResolvedImageConfig: { runtime: false, tier: 'stable' },
  ResolvedTtyConfig: { runtime: false, tier: 'stable' },
  ResolvedWebConfig: { runtime: false, tier: 'stable' },
  // The terminal session a tty config's setup and nav receive, and the terminal look it configures
  Keys: { runtime: false, tier: 'stable' },
  TerminalOptions: { runtime: false, tier: 'stable' },
  TerminalTheme: { runtime: false, tier: 'stable' },
  TtyScreen: { runtime: false, tier: 'stable' },
  TtySession: { runtime: false, tier: 'stable' },
  // The terminal engine, for scripts of your own
  DARK_THEME: { runtime: true, tier: 'experimental' },
  LIGHT_THEME: { runtime: true, tier: 'experimental' },
  openTtySession: { runtime: true, tier: 'experimental' },
  OpenTtySession: { runtime: false, tier: 'experimental' },
  parseKeys: { runtime: true, tier: 'experimental' },
  renderTtyScreen: { runtime: true, tier: 'experimental' },
  RenderTtyScreen: { runtime: false, tier: 'experimental' },
  resolveTerminalOptions: { runtime: true, tier: 'experimental' },
  ResolvedTerminalOptions: { runtime: false, tier: 'experimental' },
  TERMINAL_DEFAULTS: { runtime: true, tier: 'experimental' },
  TtySessionOptions: { runtime: false, tier: 'experimental' },
};

const INDEX = join(import.meta.dirname, '..', 'src', 'index.ts');

/** Every name src/index.ts exports, read with the type checker, with its tier from the declaration's JSDoc. */
function exportedSurface(): Map<string, { runtime: boolean; tier: 'stable' | 'experimental' }> {
  const program = ts.createProgram([INDEX], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(INDEX);
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) throw new Error('src/index.ts is not a module');
  const surface = new Map<string, { runtime: boolean; tier: 'stable' | 'experimental' }>();
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    const declaration = symbol.declarations?.[0];
    const experimental = declaration !== undefined && ts.getJSDocTags(declaration).some(tag => tag.tagName.text === 'experimental');
    surface.set(exported.name, {
      runtime: Object.hasOwn(runtime, exported.name),
      tier: experimental ? 'experimental' : 'stable',
    });
  }
  return surface;
}

describe('the public API surface', () => {
  const surface = exportedSurface();

  it('exports exactly the pinned names, runtime and type-only alike', () => {
    expect([...surface.keys()].sort()).toEqual(Object.keys(SURFACE).sort());
  });

  it('marks each export with its pinned tier', () => {
    for (const [name, pinned] of Object.entries(SURFACE)) {
      expect({ name, ...surface.get(name) }).toEqual({ name, ...pinned });
    }
  });

  it('names every export instead of re-exporting whole modules', () => {
    const text = readFileSync(INDEX, 'utf8');
    expect(text).not.toMatch(/export\s+(type\s+)?\*/);
  });
});
