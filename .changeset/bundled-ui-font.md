---
"@noctcore/showcase-kit": minor
---

Frames, the hero banner and portfolio images now draw their text with fonts bundled in the package instead of the machine's system fonts: Manrope (variable, OFL 1.1) for frame titles, the browser address bar and the hero's name and tagline, and the already bundled JetBrains Mono for the `terminal` style's tab. The fonts are inlined into the rendered page, so nothing is fetched and nothing depends on installed fonts, and glyphs keep their unhinted widths, so the same captures framed on Linux, macOS and Windows come out the same size with the text in the same place (only the antialiasing of glyph edges differs). The hero's name is now Manrope Bold with slightly tighter tracking and the tagline Manrope Medium. Text in scripts Manrope does not cover (CJK, Arabic, Hebrew, Devanagari, emoji) still falls back to system fonts.

> [!WARNING]
> The default look of every framed image, hero and portfolio image changes once. Images you committed are not wrong, but the next `showcase frame`, `showcase hero` or `showcase portfolio` (or `showcase all`) rewrites them with new bytes. Regenerate them all in one commit after upgrading, so the change lands once instead of file by file.
