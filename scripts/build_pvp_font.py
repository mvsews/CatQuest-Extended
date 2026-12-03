"""Build the original 64-digit font used by the PvPMeter live mailbox.

All glyphs are simple rectangles drawn here; no external font is required.
M and N calibrate terminal-ink widths exactly like CatQuest's readiness font.
"""
import json
from pathlib import Path
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "lasthavens-addon-manager/vendor"
alphabet = "".join(chr(n) for n in range(33, 127) if chr(n) not in "MN")[:64]
chars = alphabet + "MN"
names = [".notdef"] + [f"c{ord(char)}" for char in chars]
builder = FontBuilder(512, isTTF=True)
builder.setupGlyphOrder(names)
builder.setupCharacterMap({ord(char): f"c{ord(char)}" for char in chars})
glyphs = {}
for name in names:
    pen = TTGlyphPen(None)
    pen.moveTo((0, 0)); pen.lineTo((256, 0)); pen.lineTo((256, 384)); pen.lineTo((0, 384)); pen.closePath()
    glyphs[name] = pen.glyph()
builder.setupGlyf(glyphs)
metrics = {name: (512, 0) for name in names}
for char in alphabet:
    metrics[f"c{ord(char)}"] = (1024, 0)
metrics["c78"] = (5120, 0)
builder.setupHorizontalMetrics(metrics)
builder.setupHorizontalHeader(ascent=512, descent=0)
builder.setupNameTable({"familyName": "PvPMeter Transport", "styleName": "Regular",
    "uniqueFontIdentifier": "PvPMeterTransport-1", "fullName": "PvPMeter Transport",
    "psName": "PvPMeterTransport"})
builder.setupOS2(sTypoAscender=512, sTypoDescender=0, usWinAscent=512, usWinDescent=0)
builder.setupPost()
builder.setupMaxp()
target = OUT / "pvp-data.ttf"
builder.save(target)
with TTFont(target) as font:
    assert font["hhea"].numberOfHMetrics == font["maxp"].numGlyphs
    data = target.read_bytes()
    records = {data[at:at+4].decode("ascii"): at for at in range(12, 12 + int.from_bytes(data[4:6], "big") * 16, 16)}
    info = {"metrics_version": 2, "alphabet": alphabet, "glyph_offsets": [
        font.reader.tables["hmtx"].offset + font.getGlyphID(f"c{ord(char)}") * 4 for char in alphabet],
        "hmtx_checksum_offset": records["hmtx"] + 4,
        "hmtx_offset": font.reader.tables["hmtx"].offset, "hmtx_length": font.reader.tables["hmtx"].length,
        "head_adjustment_offset": font.reader.tables["head"].offset + 8,
        "units_per_em": 512, "bytes": len(data)}
(OUT / "pvp-data.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
print(f"PvPMeter data font: {len(data)} bytes, {len(alphabet)} digits per read")
