#!/usr/bin/env python3
"""
tools/print-ready/misfit-mark.py — brand lockup generator for Misfit Ministries.

Why this exists: a raster can only ever be *rescued* by upscaling. A mark drawn
from real type metrics is crisp at 4000 px, 8000 px, or on a side of a truck,
and it costs nothing to regenerate. For anything that is purely type — the
MIS-FIT hyphen lockup, chest marks, back marks, series stamps — generate it here
instead of upscaling an AI render.

Outputs, into --out-dir (default out/marks):
  <slug>.svg                      vector master (hand this to a printer)
  <slug>-print.png                raster print master at the exact preset box, 300 dpi
  <slug>-proof-on-black.jpg       how it reads on a dark garment
  <slug>-thumb.jpg                1400px storefront thumb
  catalog/manifest.json           asset record updated (build-catalog.mjs consumes it)

The PNG/proof/thumb steps need Pillow; the SVG does not.

The lockup geometry (measured, not eyeballed):

    MIS-        top row, hyphen set immediately after the last letter
    FIT         bottom row, left edge shared with the top row
    PSYCH       optional letterspaced kicker
    SUBLINE     optional small-caps footnote

usage:
  python3 tools/print-ready/misfit-mark.py --front MISFIT --back PSYCH --preset dtg-4500
  python3 tools/print-ready/misfit-mark.py --wordmark "KINGDOM MUSTER" --slug kingdom-muster
  python3 tools/print-ready/misfit-mark.py --front MISFIT --preset chest-1050 --frame
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))

# pixel boxes at 300 dpi — kept in sync with PRESETS in prep.mjs
PRESETS = {
    "dtg-4500": (4500, 5400),
    "dtg-3600": (3600, 4400),
    "chest-1050": (1050, 1050),
    "square-4000": (4000, 4000),
    "poster-12x12": (3600, 3600),
    "poster-16x20": (4800, 6000),
    "poster-18x24": (5400, 7200),
    "sticker-3x3": (900, 900),
}

FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSerif-Bold.ttf",
    "/data/data/com.termux/files/usr/share/ttf-dejavu/ttf/DejaVuSerif-Bold.ttf",
    "C:/Windows/Fonts/georgiab.ttf",
    "/System/Library/Fonts/Supplemental/Georgia Bold.ttf",
]
SANS_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/data/data/com.termux/files/usr/share/ttf-dejavu/ttf/DejaVuSans-Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
]


def find_font(cands):
    for c in cands:
        if os.path.exists(c):
            return c
    try:
        out = subprocess.run(["fc-match", "-f", "%{file}", "serif:bold"],
                             capture_output=True, text=True, timeout=10).stdout.strip()
        if out and os.path.exists(out):
            return out
    except Exception:
        pass
    return None


def hex_rgb(h):
    h = (h or "#000000").lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def esc(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class Face:
    """One font at one size. Measures everything it can; estimates the rest."""

    def __init__(self, path, size: float):
        self.path, self.size = path, float(size)
        self.f = None
        if path:
            try:
                from PIL import ImageFont
                self.f = ImageFont.truetype(path, int(round(size)))
            except Exception as e:
                print(f"  (Pillow/FreeType unavailable: {e}; using estimated metrics)", file=sys.stderr)

    @property
    def measured(self):
        return self.f is not None

    def width(self, text: str) -> float:
        return float(self.f.getlength(text)) if self.f else len(text) * self.size * 0.62

    def tracked(self, text: str, tracking: float) -> float:
        if not text:
            return 0.0
        return self.width(text) + tracking * (len(text) - 1)

    def cap_height(self) -> float:
        if self.f:
            try:
                x0, y0, x1, y1 = self.f.getbbox("H")
                return max(1.0, float(y1 - y0))
            except Exception:
                pass
        return self.size * 0.72

    def descent(self) -> float:
        if self.f:
            return float(self.f.getmetrics()[1])
        return self.size * 0.22


def split_word(word: str, at=None):
    """Hyphenate at a syllable boundary (pyphen when installed).

    Hyphenation is looked up on the LOWERCASE word — English hyphenation
    dictionaries are pattern tables keyed by case, so an all-caps lookup
    silently returns nothing and every word falls back to the crude cut.
    """
    raw = word.upper()
    if at is not None:
        return raw[:at], raw[at:]
    try:
        import pyphen
        low = word.lower()
        d = pyphen.Pyphen(lang="en_US")
        try:
            raw_pos = list(d.positions(low))
        except Exception:
            raw_pos = [i for i, ch in enumerate(d.inserted(low)) if ch in "-\u00b7\u2027"]
        pos = [i for i in raw_pos if 0 < i < len(low)]
        if pos:
            # prefer the split closest to the middle; ties go to the earlier
            # cut, which is what makes MIS-FIT read right and MISF-IT wrong.
            pick = min(pos, key=lambda i: (abs(2 * i - len(low)), i))
            return raw[:pick], raw[pick:]
    except Exception:
        pass
    mid = len(raw) // 2
    for d in (0, -1, 1, -2, 2):
        i = mid + d
        if 0 < i < len(raw) and raw[i] in "AEIOUY":
            return raw[:i], raw[i:]
    return raw[:mid], raw[mid:]


# layout constants, in ems of the lockup cap size. Shared by the SVG and the
# PNG renderer so the two can never drift apart.
LOCK_LEAD = 1.32      # baseline-to-baseline between stacked cap rows
KICKER_EM = 0.285     # kicker size
SUBLINE_EM = 0.125    # footnote size
GAP_KICKER = 0.34     # space above the kicker
GAP_SUBL = 0.16       # space above the footnote
FILL_H = 0.72         # how much of the box height the whole stack may use
TRACK_FRAC = 0.05     # inter-letter space


def layout(args):
    """Return (W, H, rows, face, inset). Each row is fully positioned."""
    W, H = PRESETS[args.preset] if args.preset else (args.width, args.height)
    inset = round(W * 0.055)

    top = bot = None
    if args.front:
        top, bot = split_word(args.front, args.split)
    elif args.wordmark:
        words = args.wordmark.upper().split()
        top, bot = words[0], " ".join(words[1:]) if len(words) > 1 else ""
    else:
        top, bot = "MIS", "FIT"

    probe = Face(args.font, 400)
    cap_units = probe.cap_height() / 400.0          # 0.729 for DejaVu Serif Bold
    hy_units = (probe.width("-") or 160.0) / 400.0
    track_frac = (args.tracking / args.cap_size) if (args.tracking and args.cap_size) else TRACK_FRAC

    def w_units(text):
        return probe.tracked(text, 400 * track_frac) / 400.0 if text else 0.0

    single = not (top and bot)
    text1 = (args.wordmark or top or "MISFIT").upper() if single else top
    text2 = "" if single else bot

    avail_w = W - 2 * inset * 1.75
    stack_units = cap_units * (1.0 if single else LOCK_LEAD * 2 - (LOCK_LEAD - 1.0))
    if not single:
        stack_units = cap_units * LOCK_LEAD + cap_units          # row1 step + row2 cap
    else:
        stack_units = cap_units
    if args.back:
        stack_units += cap_units * KICKER_EM + GAP_KICKER
    if args.subline:
        stack_units += cap_units * SUBLINE_EM + GAP_SUBL

    size_from_h = (H * FILL_H) / max(stack_units, 0.5)
    size_from_w = avail_w / max(w_units(text1) + (0 if single else hy_units + 0.02), w_units(text2), 0.5)
    size = args.cap_size or max(120.0, min(size_from_h, size_from_w))

    face = Face(args.font, round(size))
    cap = face.cap_height()
    track = round(size * track_frac)

    rows = []
    if single:
        w = face.tracked(text1, track)
        rows.append(dict(kind="lock", text=text1, face=face, tracking=track,
                         x=round((W - w) / 2), cap=cap))
    else:
        hy_w = round(face.width("-") or size * hy_units)
        hy_gap = round(size * 0.02)
        top_w, bot_w = face.tracked(text1, track), face.tracked(text2, track)
        block_w = max(top_w + hy_gap + hy_w, bot_w)
        x0 = round((W - block_w) / 2)
        rows.append(dict(kind="lock", text=text1, face=face, tracking=track, x=x0, cap=cap,
                         hyphen=dict(after=top_w + hy_gap, w=round(hy_w * 0.74))))
        rows.append(dict(kind="lock", text=text2, face=face, tracking=track, x=x0, cap=cap))

    def fit(font_path, text, start_size, tfrac, max_w):
        """Shrink a letterspaced line until it fits the box. Tracking scales with
        the size, otherwise a long subline walks off the right edge."""
        sz, tr = start_size, tfrac
        for _ in range(4):
            m = Face(font_path, round(sz))
            w = m.tracked(text, sz * tr)
            if w <= max_w or sz < 24:
                return m, sz * tr
            sz *= max_w / w
        m = Face(font_path, round(sz))
        return m, sz * tr

    line_max_w = W - 2 * inset * 1.4
    if args.back:
        k, ktrack = fit(args.font, args.back.upper(), size * KICKER_EM, 0.30, line_max_w)
        rows.append(dict(kind="kicker", text=args.back.upper(), face=k,
                         tracking=ktrack, x=0, cap=k.cap_height(), center=True))
    if args.subline:
        sb, sbtrack = fit(args.sans or args.font, args.subline.upper(),
                          size * SUBLINE_EM, 0.26, line_max_w)
        rows.append(dict(kind="subline", text=args.subline.upper(), face=sb,
                         tracking=sbtrack, x=0, cap=sb.cap_height(), center=True))

    # baselines, relative; then centre the whole stack in the box
    rel = [rows[0]["cap"]]
    for i in range(1, len(rows)):
        prev, r = rows[i - 1], rows[i]
        if r["kind"] == "lock":
            rel.append(rel[-1] + cap * LOCK_LEAD)
        elif r["kind"] == "kicker":
            rel.append(rel[-1] + size * GAP_KICKER + r["cap"])
        else:
            rel.append(rel[-1] + size * GAP_SUBL + r["cap"])
    top_edge = 0.0
    total = rel[-1] - top_edge
    shift = round((H - total) / 2 - top_edge)
    for r, base in zip(rows, rel):
        r["baseline"] = int(base) + shift
        if r.get("center"):
            w = r["face"].tracked(r["text"], r["tracking"])
            r["x"] = round((W - w) / 2)
        if r.get("hyphen"):
            r["hyphen"]["after"] = int(r["hyphen"]["after"])  # x offset is absolute-ish
    if rows and rows[0]["baseline"] - rows[0]["cap"] < inset + 4:
        delta = int(inset + 4 - (rows[0]["baseline"] - rows[0]["cap"]))
        for r in rows:
            r["baseline"] += delta
    return W, H, rows, face, inset


def to_svg(W, H, rows, args, inset):
    p = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">',
         '<defs>',
         f'<linearGradient id="misfitGold" x1="0" y1="0" x2="1" y2="1">'
         f'<stop offset="0%" stop-color="{args.gold}"/>'
         f'<stop offset="72%" stop-color="{args.gold}"/>'
         f'<stop offset="100%" stop-color="{args.ember}"/></linearGradient>',
         '</defs>']
    if args.background.lower() != "none":
        p.append(f'<rect width="{W}" height="{H}" fill="{args.background}"/>')
    if args.frame:
        t1 = max(3, round(W * 0.0026))
        t2 = max(2, round(W * 0.0012))
        i2 = inset + round(W * 0.009)
        p.append(f'<rect x="{inset}" y="{inset}" width="{W-2*inset}" height="{H-2*inset}" '
                 f'fill="none" stroke="{args.gold}" stroke-width="{t1}"/>')
        p.append(f'<rect x="{i2}" y="{i2}" width="{W-2*i2}" height="{H-2*i2}" '
                 f'fill="none" stroke="{args.gold}" stroke-width="{t2}" opacity="0.72"/>')
    family = os.path.splitext(os.path.basename(args.font or "serif"))[0]
    for r in rows:
        fill = {"lock": "url(#misfitGold)", "kicker": args.blood, "subline": args.ink}[r["kind"]]
        stroke = ""
        if args.stroke and r["kind"] == "lock":
            stroke = f' stroke="{args.stroke_color}" stroke-width="{max(2, round(r["face"].size*0.012))}" paint-order="stroke fill"'
        x = r["x"]
        for c in r["text"]:
            if c != " ":
                p.append(f'<text x="{x:.1f}" y="{r["baseline"]}" font-family="{family}, serif" '
                         f'font-weight="bold" font-size="{r["face"].size:g}" fill="{fill}"{stroke}>{esc(c)}</text>')
            x += r["face"].width(c) + r["tracking"]
        hy = r.get("hyphen")
        if hy:
            hh = max(4, round(r["cap"] * 0.085))
            cy = r["baseline"] - r["cap"] * 0.42
            p.append(f'<rect x="{r["x"] + hy["after"]:.1f}" y="{cy - hh/2:.1f}" width="{hy["w"]}" '
                     f'height="{hh}" rx="{hh/4:.1f}" fill="{args.gold}"/>')
    p.append("</svg>")
    return "\n".join(p) + "\n"


def to_png(W, H, rows, args, out_dir, slug, inset):
    try:
        from PIL import Image, ImageDraw
    except Exception as e:
        print(f"raster  skipped (Pillow not importable here: {e}). The SVG is still a valid master;",
              "      rasterise with: node tools/print-ready/prep.mjs --in <svg> ...")
        return None

    ss = max(1, int(args.supersample))
    img = Image.new("RGBA", (W * ss, H * ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if args.background.lower() != "none":
        d.rectangle([0, 0, W * ss, H * ss], fill=hex_rgb(args.background) + (255,))
    if args.frame:
        d.rectangle([inset * ss, inset * ss, (W - inset) * ss, (H - inset) * ss],
                    outline=hex_rgb(args.gold) + (255,), width=max(3, round(W * 0.0026)) * ss)
        i2 = inset + round(W * 0.009)
        d.rectangle([i2 * ss, i2 * ss, (W - i2) * ss, (H - i2) * ss],
                    outline=hex_rgb(args.gold) + (185,), width=max(2, round(W * 0.0012)) * ss)
    for r in rows:
        color = {"lock": hex_rgb(args.gold), "kicker": hex_rgb(args.blood), "subline": hex_rgb(args.ink)}[r["kind"]]
        stroke_w = 0
        stroke_fill = None
        if args.stroke and r["kind"] == "lock":
            stroke_w = max(1, round(r["face"].size * 0.012)) * ss
            stroke_fill = hex_rgb(args.stroke_color) + (255,)
        # rasterise the font AT the supersampled size, then downscale — never
        # scale a bitmap glyph up
        face_ss = r["face"] if ss == 1 else Face(r["face"].path, r["face"].size * ss)
        f_ss = face_ss.f or r["face"].f
        x = r["x"] * ss
        for c in r["text"]:
            if c != " ":
                d.text((x, r["baseline"] * ss), c, font=f_ss, fill=color + (255,),
                       anchor="ls", stroke_width=stroke_w, stroke_fill=stroke_fill)
            x += (r["face"].width(c) + r["tracking"]) * ss
        hy = r.get("hyphen")
        if hy:
            hh = max(4, round(r["cap"] * 0.085))
            cy = r["baseline"] - r["cap"] * 0.42
            d.rectangle([(r["x"] + hy["after"]) * ss, (cy - hh / 2) * ss,
                         (r["x"] + hy["after"] + hy["w"]) * ss, (cy + hh / 2) * ss],
                        fill=hex_rgb(args.gold) + (255,))
    if ss > 1:
        img = img.resize((W, H), Image.LANCZOS)

    os.makedirs(out_dir, exist_ok=True)
    master = os.path.join(out_dir, f"{slug}-print.png")
    img.save(master, dpi=(args.dpi, args.dpi), optimize=True)
    thumb_src = img
    if args.background.lower() == "none":
        bg = Image.new("RGBA", img.size, hex_rgb(args.proof_bg) + (255,))
        bg.alpha_composite(img)
        thumb_src = bg
    thumb_src.convert("RGB").save(os.path.join(out_dir, f"{slug}-proof-on-black.jpg"), quality=88, optimize=True)
    th = thumb_src.copy()
    th.thumbnail((1400, 1400), Image.LANCZOS)
    th.convert("RGB").save(os.path.join(out_dir, f"{slug}-thumb.jpg"), quality=82, optimize=True)
    return {
        "master": os.path.relpath(master, REPO),
        "proof": os.path.relpath(os.path.join(out_dir, f"{slug}-proof-on-black.jpg"), REPO),
        "thumb": os.path.relpath(os.path.join(out_dir, f"{slug}-thumb.jpg"), REPO),
    }


def update_manifest(args, slug, W, H, files):
    man_path = os.path.join(REPO, "catalog", "manifest.json")
    os.makedirs(os.path.dirname(man_path), exist_ok=True)
    try:
        with open(man_path) as f:
            man = json.load(f)
    except Exception:
        man = {"version": 1, "brand": "misfit", "products": [], "assets": []}
    rec = {
        "slug": slug, "vectorSource": True, "source": files.get("svg"),
        "target": f"{W}x{H}", "dpi": args.dpi,
        "printSize": f'{W/args.dpi:.1f}" x {H/args.dpi:.1f}"',
        "upscale": 1.0, "generatedAt": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(timespec="seconds"),
    }
    rec.update({k: v for k, v in files.items() if k != "svg"})
    if args.product:
        rec["product"] = args.product
    hit = next((a for a in man.get("assets", []) if a.get("slug") == slug), None)
    if hit:
        hit.update(rec)
    else:
        man.setdefault("assets", []).append(rec)
    with open(man_path, "w") as f:
        json.dump(man, f, indent=2)
        f.write("\n")
    return os.path.relpath(man_path, REPO)


def main():
    p = argparse.ArgumentParser(description="Misfit Ministries typographic brandmark generator")
    p.add_argument("--front", help="word to hyphenate, e.g. MISFIT")
    p.add_argument("--split", type=int, default=None, help="hard split index (3 -> MIS/FIT)")
    p.add_argument("--back", help="kicker word under the lockup, e.g. PSYCH")
    p.add_argument("--wordmark", help="single centred line instead of a hyphen lockup")
    p.add_argument("--subline", default="", help="small-caps footnote line")
    p.add_argument("--preset", choices=sorted(PRESETS), default=None)
    p.add_argument("--width", type=int, default=4000)
    p.add_argument("--height", type=int, default=4000)
    p.add_argument("--dpi", type=int, default=300)
    p.add_argument("--cap-size", type=float, default=None, help="letter size in px (default: derived from box)")
    p.add_argument("--tracking", type=float, default=None, help="extra inter-letter space in px")
    p.add_argument("--gold", default="#d4a91e")
    p.add_argument("--ember", default="#cc2200")
    p.add_argument("--blood", default="#8b0000")
    p.add_argument("--ink", default="#efe7d6")
    p.add_argument("--stroke-color", default="#120a02")
    p.add_argument("--background", default="none", help="'none' (transparent, correct for DTG) or a hex colour")
    p.add_argument("--proof-bg", default="#0a0a0a", help="background composited behind the proof/thumb")
    p.add_argument("--frame", action="store_true", help="double rule border")
    p.add_argument("--stroke", action="store_true", help="dark hairline outline on the lockup")
    p.add_argument("--font", default=find_font(FONT_CANDIDATES))
    p.add_argument("--sans", default=find_font(SANS_CANDIDATES))
    p.add_argument("--out-dir", default=os.path.join(REPO, "out", "marks"))
    p.add_argument("--slug", default=None)
    p.add_argument("--product", default=None, help="catalog product id to attach this art to")
    p.add_argument("--supersample", type=int, default=1, help="2 = slightly softer edge AA, 4x the RAM")
    p.add_argument("--no-png", action="store_true", help="SVG only")
    p.add_argument("--dry-run", action="store_true", help="print the layout, write nothing")
    args = p.parse_args()

    W, H, rows, face, inset = layout(args)
    slug = args.slug or re.sub(r"[^a-z0-9]+", "-", (args.front or args.wordmark or "misfit").lower()).strip("-") or "misfit"
    if args.dry_run:
        for r in rows:
            print(f'{r["kind"]:8} "{r["text"]}"  size={r["face"].size:.0f} x={r["x"]} baseline={r["baseline"]} '
                  f'width={r["face"].tracked(r["text"], r["tracking"]):.0f}')
        print(f"box {W}x{H}  font={os.path.basename(args.font or '(none)')}  measured={face.measured}")
        return

    svg = to_svg(W, H, rows, args, inset)
    os.makedirs(args.out_dir, exist_ok=True)
    svg_path = os.path.join(args.out_dir, f"{slug}.svg")
    with open(svg_path, "w") as f:
        f.write(svg)
    files = {"svg": os.path.relpath(svg_path, REPO)}
    print(f"svg     {files['svg']}  {W}x{H}  cap={face.cap_height():.0f}px  "
          f"metrics={'measured' if face.measured else 'estimated'}")

    if not args.no_png:
        files.update(to_png(W, H, rows, args, args.out_dir, slug, inset) or {})

    man = update_manifest(args, slug, W, H, files)
    print(f"manifest {man}  (asset '{slug}')")


if __name__ == "__main__":
    main()
