# Themes

Matching palettes for the tinkerglass console and DJI's stock UI on Goggles 3,
firmware 01.00.1600. Included by default in normal installations (beta), with
**Original** selected: the console keeps its own colors and DJI's menus stay stock until
you choose a palette.

Choose **More → tinkerglass → Settings → Themes → Theme**:

| Theme | Accent | Surfaces |
|---|---|---|
| Original (default) | Each UI's original | Unchanged |
| Tinkerglass | Teal, the console's own colors | Blue-green black |
| Ember | Peach | Warm brown-black |
| Ocean | Blue | Navy |
| Violet | Lavender | Purple-black |
| Joshua | Blue violet (`#8A2BE2`) | Deep plum |
| Neon | Electric green (`#18FF62`) | Forest-black |
| Custom | Configurable | Configurable |

The web panel previews only the active palette's surfaces, borders, text and accent.
Choose **Theme** in its standard settings form; changes auto-save through the same
`themes.palette` setting as the goggles console. Choices apply live, without
restarting the goggles UI or closing the console. From the host:
`./tg config themes palette=Ember`. Removing the mod restores the original colors;
a saved choice has no effect while the mod is not selected.

Choose **Custom** to reveal a color picker for each of the 24 palette roles in the
web settings form (`color` settings). Custom colors start with the Tinkerglass palette
and persist when choosing another theme. The goggles can select Custom; individual colors are edited through
the web panel or CLI, for example:

```sh
./tg config themes palette=Custom 'card=#101820' 'card_edge=#29434e' 'accent=#18ff62'
```

Color values must be exactly `#RRGGBB` (stored lower case); config writes reject malformed
values, and a malformed value already saved reads as that role's default, like any typed
setting. RGB changes preserve each role's existing opacity, including translucent dividers. Custom colors can reduce contrast, so choose readable
text/background pairs. Diagnostic rows and details retain a fixed readable surface and ink;
warning, error and status colors remain protected.

## Rendering

The roles and palettes are the platform's ([contract/palette.json](../../contract/palette.json),
generated into `tg_palette_contract.h`, parsed by `tg_palette.h`): the UI toolkit's own colors are
its Tinkerglass palette, and this mod only selects one by name. The console reads the selection
(`themes.palette`, and the role colors only for Custom) without depending on this mod's sources.
The stock color matches and bitmap offsets are in [contract.json](contract.json).
Warnings, errors and status dots keep their semantic colors.

DJI's UI is Embedded Wizard 11 in `libew_gls.so`, rendered by
`libewrte_gfx_soft.11.00.so`. Many menu colors are inlined, so wrapping the theme
getter does not affect them. The mod instead wraps:

- `EwPackColor`: exact RGB matches in drawing colors, before premultiplication.
- `EwFillRectangle`: the stock translucent-black menu-row fill, using the
  console's opaque selection color without changing black text or bitmap tint.
- `EwBmpLoadFrame`: decoded RGBA8888 built-in UI art, including focus rings and
  selected icons.
- `EwBmpLoadClut`: decoded indexed UI palettes.
- `CoreRoot__DoesNeedUpdate`: applies a pending palette on the UI thread, drains
  queued drawing with `EwFlushTasks`, drops decoded resources through
  `EwCleanSurfaceCache`, and invalidates the root for a complete repaint.

The loader reads the palette from one committed config revision and publishes a locked
snapshot of the next choice and custom colors; only the UI thread changes the active custom
palette after draining drawing tasks. Its initial file stamps precede module initialization,
so changes made during init are delivered after the watcher starts. The watcher never touches
UI objects or surfaces. Primitive colors are packed at drawing time, not stored
themed in widgets. The engine reloads discarded bitmap pixels from their
unchanged resources, so repeated switches retain original alpha and border
shading, and **Original** can restore the stock artwork exactly. No decoded
surface pointers are retained. The open console also follows external changes.

The stock menu panel and selected-row backgrounds are stretched bitmap assets,
not flat drawing colors. Their firmware-specific resource offsets live in the
contract. These two assets use the console's card and selection colors, with
opaque interiors and antialiased corners, so wallpaper cannot alter their colors.
The panel's lighter stroke uses the console's card-edge color; its original
fill/stroke blend and rounded-edge coverage are retained.

The bitmap hooks accept only resources whose descriptors reside in the stock
UI library. They change decoded RAM, never resource data or files. Alpha is
preserved outside background assets and the menu-row fill. Other white/black
drawing colors, safety red/orange/green, external JPEG backgrounds, video and
other mods' generated bitmaps are unchanged. Outside the background assets, only
the listed exact colors change; arbitrary artwork and other colors are not
globally hue-shifted.

No constructors, direct widget-field mutation, instruction patches or firmware assets.
Missing symbols stop the mod at start. A stock bitmap whose surface is not the expected
layout is passed through as decoded (DJI's art loads unthemed), reported once. Host tests use synthetic bitmap data;
hardware validation and untested cases are listed in [safety](../../docs/safety.md).
