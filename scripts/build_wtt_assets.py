"""Generate synthetic QR texture data and two minimal calibration fonts."""
import sys
from pathlib import Path
root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root/'.tmp/wtt-build-deps'))
import qrcode
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
out = root/'WoWTransportTest'
qr = qrcode.QRCode(border=4, error_correction=qrcode.constants.ERROR_CORRECT_M)
qr.add_data('WTT1:1971:QR');qr.make(fit=True)
rows=[''.join('1' if c else '0' for c in row) for row in qr.get_matrix()]
(out/'QRData.lua').write_text('WoWTransportTestQR = {\n'+''.join('"'+row+'",\n' for row in rows)+'}\n',encoding='utf8')
for revision, value in [('A',65),('B',66)]:
    b=FontBuilder(1024,isTTF=True)
    names=['.notdef','low','high','data','tail']; b.setupGlyphOrder(names)
    b.setupCharacterMap({76:'low',72:'high',68:'data',126:'tail'})
    glyphs={}
    for name in names:
        pen=TTGlyphPen(None);pen.moveTo((0,0));pen.lineTo((256,0));pen.lineTo((256,512));pen.lineTo((0,512));pen.closePath();glyphs[name]=pen.glyph()
    b.setupGlyf(glyphs)
    b.setupHorizontalMetrics({'.notdef':(512,0),'low':(256,0),'high':(4336,0),'data':((16+value)*16,0),'tail':(512,0)})
    b.setupHorizontalHeader(ascent=800,descent=0)
    b.setupNameTable({'familyName':'WTT'+revision,'styleName':'Regular','uniqueFontIdentifier':'WTT'+revision,'fullName':'WTT'+revision,'psName':'WTT'+revision})
    b.setupOS2(sTypoAscender=800,sTypoDescender=0,usWinAscent=800,usWinDescent=0);b.setupPost();b.setupMaxp()
    b.save(out/('Probe'+revision+'.ttf'))
print('Generated QR fixture and font A/B (65/66)')
