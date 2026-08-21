# media

Brand sources for memonaut. `logo.svg`, `icon.svg` and `preview.svg` are **authored**; `preview.png` and `icon.png` are **generated** by `build.sh` and should never be hand-edited.

| Source        | Published as  | How                            |
| ------------- | ------------- | ------------------------------ |
| `preview.svg` | `preview.png` | `./media/build.sh` (1280x640)  |
| `icon.svg`    | `icon.png`    | `./media/build.sh` (512x512)   |
| `logo.svg`    | itself        | used directly wherever SVG fits |

## Regenerating

```sh
./media/build.sh
```

Needs Inkscape (rasteriser) and ImageMagick (downsampler). It does not need any font installed: the wordmark and the tagline in `preview.svg` are outlines, not text. Everything is rendered at 2x and downsampled, because the mark is a hard-edged wedge and rasterising straight to the target size stairsteps its arc.

The README points at `https://raw.githubusercontent.com/wighawag/memonaut/main/media/preview.png`, which is also the URL to use for `og:image` if a site ever appears. It is 1280x640, the 2:1 ratio Open Graph and Twitter/X both accept without cropping.

## The mark

A lamp sweeping a dark archive of conversations. The one it catches is the search result, and the two outlined bubbles are everything it did not reach: the archive is always bigger than the match. It says *searching past conversations* without leaning on a magnifier or a brain, and the sweep is what keeps it from being another chat-bubble logo.

Things that are easy to "fix" by mistake:

- **The beam is opaque, never translucent.** A translucent amber wedge over the dark card (`#12141a`) turns brown. Solid amber renders identically everywhere.
- **The match is knocked out of the beam, not drawn on top of it.** Every corner of the bubble, including the tail, is checked to sit inside the wedge. If it grows and leaks past the wedge edge, the part that leaks disappears on a dark background, and the "caught in the light" reading goes with it.
- **The far edge of the beam is an arc, not a straight cut.** As a triangle the mark read as a cursor or an arrow. The arc is what makes it light.
- **Ink is `currentColor`** in `logo.svg`, so one file serves light and dark; only the amber is fixed. The amber is reserved for two things and nothing else: the light, and the thing the light found.

## icon.svg is not logo.svg

Two deliberate differences, both worth keeping:

1. **No ghost bubbles.** They are what turns the mark into a scene, and a scene is what dies below ~32px.
2. **Its own dark plate with light ink.** A transparent icon with dark ink vanishes on a dark browser tab. The plate is `#12141a` with `rx="48"` and the mark is scaled to `0.86` inside it, which gives even 35px margins around the ink.

The beam, the match and the lamp are otherwise byte-identical to `logo.svg`. That duplication across three files is intentional (each needs different ink and a different frame) but it can rot silently, so `build.sh` compares the geometry and fails loudly before rendering.

## Type

The wordmark is **URW Gothic Demi**, an Avant Garde clone: the 1970s geometric that carries "-naut" without any rocket iconography. The tagline is **JetBrains Mono**, because this is a CLI first. Neither font is vendored, because neither is needed at build time.

URW Gothic is AGPL-3 with a font exception, and this repo is AGPL-3.0-only, so the outlines can live in `preview.svg`.

Both sizes were solved to a target width rather than picked, so they can be re-derived. To regenerate after a copy change, set the text with `font-family:'URW Gothic';font-weight:bold` (the plain family name resolves to Book, which is too light) at `123.168px` for the wordmark, `font-family:'JetBrains Mono'` at `28.528px` for the tagline, positioned at `x=470,y=320` and `x=474,y=414`, then:

```sh
inkscape text.svg --export-text-to-path --export-plain-svg -o outlined.svg
```

and paste the two path `d` attributes back into `preview.svg`.

## Directions that were tried and dropped

- **A helmet with a fork graph in the visor.** Read as headphones at small sizes and stacked two metaphors that fought each other.
- **Bubbles receding into the past.** The best small-size survivor of the three, but chat bubbles alone are the most-used motif in software and the "past" was carried only by a scale ramp.
- **A speech bubble as a porthole.** The most logo-like silhouette, and its lens survives here as the lamp head, but a circle with something inside it is well-trodden, and evenly spaced dots inside read as a clock face.
- **A tailed loupe as the lamp head.** The tail on the rim read as a hook or a chipped edge at every size and fought the beam for direction.

## Known gaps

- **The icon does not resolve at 16px.** The lamp, the beam and the bubble merge into an amber smudge. A purpose-drawn 16px glyph would fix it and would stop looking like the logo; that trade was declined. Revisit only if the favicon becomes a real recognition surface.
- **The tagline is decorative at feed-thumbnail size**, which is normal for an Open Graph card: the wordmark carries the recognition.
- **There is no light-background variant of the card.** `preview.png` is dark only. `logo.svg` covers light backgrounds on its own.
