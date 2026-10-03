#!/usr/bin/env python3
"""
Builds src/data/fonts.json — the catalog of Google Fonts families used as
font-matching candidates.

Usage:
  npm pack google-font-metadata && tar -xzf google-font-metadata-*.tgz
  python3 scripts/build-font-catalog.py package/data > src/data/fonts.json
"""
import json
import sys
import os

data_dir = sys.argv[1] if len(sys.argv) > 1 else 'package/data'
v2 = json.load(open(os.path.join(data_dir, 'google-fonts-v2.json')))
variable = json.load(open(os.path.join(data_dir, 'variable.json')))

# Hebrew families that are decorative variants (excluded: they almost never
# appear as body/headline text and slow down matching).
HEBREW_EXCLUDE_PREFIX = ('Rubik ',)
HEBREW_EXCLUDE = {'Bona Nova SC', 'Handjet'}

# Popular Latin families (ordered roughly by popularity).
LATIN = """Roboto|Open Sans|Montserrat|Poppins|Lato|Inter|Roboto Condensed|Oswald|Noto Sans|Raleway|Nunito Sans|Nunito|Roboto Mono|Rubik|Ubuntu|Playfair Display|Roboto Slab|Merriweather|Work Sans|PT Sans|Kanit|Lora|DM Sans|Fira Sans|Quicksand|Mulish|Barlow|Inconsolata|IBM Plex Sans|Titillium Web|Heebo|Manrope|Libre Baskerville|Karla|PT Serif|Josefin Sans|Noto Serif|Bebas Neue|Source Sans 3|Libre Franklin|Mukta|Dosis|Arimo|Cabin|Anton|Bitter|Archivo|Abel|Space Grotesk|EB Garamond|Outfit|Lexend|Exo 2|Plus Jakarta Sans|Oxygen|Assistant|Hind|Prompt|Teko|Crimson Text|Figtree|Dancing Script|Pacifico|Signika|Fjalla One|Barlow Condensed|Lobster|Overpass|Cormorant Garamond|Caveat|Red Hat Display|Maven Pro|Varela Round|Asap|Archivo Black|Abril Fatface|Comfortaa|Shadows Into Light|Permanent Marker|Indie Flower|Yanone Kaffeesatz|Saira|Rajdhani|Zilla Slab|Sora|Urbanist|Public Sans|Chakra Petch|Righteous|Questrial|Alegreya|Cinzel|Courier Prime|Space Mono|JetBrains Mono|Source Code Pro|IBM Plex Mono|IBM Plex Serif|Source Serif 4|Spectral|Vollkorn|Domine|Noticia Text|Old Standard TT|Gelasio|Carlito|Caladea|Tinos|Cousine|Arvo|Alfa Slab One|Black Ops One|Russo One|Bangers|Staatliches|Fredoka|Kalam|Satisfy|Great Vibes|Sacramento|Amatic SC|Patrick Hand|Gloria Hallelujah|Architects Daughter|Luckiest Guy|Passion One|Paytone One|Squada One|Ultra|Bungee|Press Start 2P|Orbitron|Audiowide|Monoton|Poiret One|Josefin Slab|Philosopher|Lilita One|Baloo 2|Changa|Encode Sans|Be Vietnam Pro|Albert Sans|Archivo Narrow|League Spartan|Antonio|Inter Tight|Instrument Sans|Instrument Serif|DM Serif Display|DM Serif Text|Prata|Marcellus|Cormorant|Bodoni Moda|Libre Bodoni|Crimson Pro|Merriweather Sans|Literata|Newsreader|Fraunces|Atkinson Hyperlegible|Hanken Grotesk|Schibsted Grotesk|Onest|Didact Gothic|Catamaran|Exo|PT Sans Narrow|Fira Sans Condensed|Fira Sans Extra Condensed|Sofia Sans|Sofia Sans Condensed|Pathway Gothic One|Kumbh Sans|Jost|Epilogue|Syne|Unbounded|Bricolage Grotesque|Gabarito|Wix Madefor Display|Wix Madefor Text|Readex Pro|Noto Sans Display|Varela|Ubuntu Condensed|Ubuntu Mono|Red Hat Text|Montserrat Alternates|Comic Neue|Kaushan Script|Yellowtail|Cookie|Allura|Parisienne|Courgette|Handlee|Rock Salt|Special Elite|VT323|Silkscreen|Creepster|Titan One|Chewy|Concert One|Oleo Script|Rubik Mono One|Graduate|Playball|Merienda|Gochi Hand|Caveat Brush|Lexend Deca|Sen|Livvic|Mona Sans|Hubot Sans|Geist|Geist Mono|Funnel Display|Afacad|Belleza|Tenor Sans|Cormorant Infant|Libre Caslon Text|Libre Caslon Display|Playfair|Young Serif|Gloock|Rozha One|Yeseva One|Alata|Lalezar|Bowlby One|Bowlby One SC|Patua One|Kreon|Rokkitt|Roboto Serif|Roboto Flex|Noto Serif Display|Shrikhand|Fugaz One|Racing Sans One|Bungee Shade|Sigmar|Sigmar One|Dela Gothic One|Rampart One|Bree Serif|Changa One|Coda|Days One|Electrolize|Michroma|Saira Condensed|Saira Extra Condensed|Barlow Semi Condensed|Encode Sans Condensed|Six Caps|League Gothic|Alumni Sans|Smooch Sans|Tilt Warp|Anybody""".split('|')

CAT = {'sans-serif': 'sans', 'serif': 'serif', 'display': 'display',
       'handwriting': 'hand', 'monospace': 'mono'}


def entry(fid, popularity):
    m = v2[fid]
    fam = m['family']
    scripts = [s for s in ('hebrew', 'latin') if s in m['subsets']]
    e = {'f': fam, 'c': CAT.get(m['category'], 'sans'), 's': scripts, 'p': popularity}
    ax = variable.get(fid, {}).get('axes', {})
    has_italic = 'italic' in m['styles']
    if 'wght' in ax:
        lo, hi = int(float(ax['wght']['min'])), int(float(ax['wght']['max']))
        e['w'] = [lo, hi]
        e['v'] = 1
        if has_italic:
            # ital axis (variable) or separate italic variable files: either way
            # css2 accepts "ital,wght@0,lo..hi;1,lo..hi"
            e['i'] = 1
    else:
        ws = sorted(set(int(w) for w in m['weights']))
        e['w'] = ws
        if has_italic:
            italic_ws = sorted(set(int(k) for k, v in m['variants'].items()
                                   if 'italic' in v))
            e['i'] = italic_ws if italic_ws else 1
    return e


out = []
seen = set()
# Hebrew first
heb = sorted([k for k, v in v2.items() if 'hebrew' in v['subsets']])
for fid in heb:
    fam = v2[fid]['family']
    if fam in HEBREW_EXCLUDE or (fam.startswith(HEBREW_EXCLUDE_PREFIX) and fam != 'Rubik'):
        continue
    out.append(entry(fid, 0))
    seen.add(fid)
for i, fam in enumerate(LATIN):
    fid = fam.strip().lower().replace(' ', '-')
    if fid in seen or fid not in v2:
        continue
    seen.add(fid)
    out.append(entry(fid, i + 1))

json.dump(out, sys.stdout, ensure_ascii=False, separators=(',', ':'))
