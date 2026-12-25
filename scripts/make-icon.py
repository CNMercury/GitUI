from PIL import Image, ImageDraw
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'assets')
os.makedirs(OUT, exist_ok=True)
S = 1024
BG_TOP = (24, 60, 47)
BG_BOTTOM = (9, 27, 21)
CREAM = (247, 242, 231, 255)
ORANGE = (241, 132, 98, 255)

# Subtle vertical gradient background inside a rounded-square mask.
grad = Image.new('RGB', (S, S))
gd = ImageDraw.Draw(grad)
for y in range(S):
    t = y / (S - 1)
    gd.line([(0, y), (S, y)], fill=(int(BG_TOP[0] * (1 - t) + BG_BOTTOM[0] * t), int(BG_TOP[1] * (1 - t) + BG_BOTTOM[1] * t), int(BG_TOP[2] * (1 - t) + BG_BOTTOM[2] * t)))
mask = Image.new('L', (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=232, fill=255)
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
img.paste(grad, (0, 0), mask)
d = ImageDraw.Draw(img)

# Hairline inner rim for a crafted app-icon feel.
rim = Image.new('RGBA', (S, S), (0, 0, 0, 0))
ImageDraw.Draw(rim).rounded_rectangle([24, 24, S - 25, S - 25], radius=214, outline=(246, 240, 227, 42), width=8)
img = Image.alpha_composite(img, rim)
d = ImageDraw.Draw(img)

def bezier(p0, p1, p2, p3, n=100):
    pts = []
    for i in range(n + 1):
        t = i / n
        u = 1 - t
        x = u*u*u*p0[0] + 3*u*u*t*p1[0] + 3*u*t*t*p2[0] + t*t*t*p3[0]
        y = u*u*u*p0[1] + 3*u*u*t*p1[1] + 3*u*t*t*p2[1] + t*t*t*p3[1]
        pts.append((x, y))
    return pts

def stroke(pts, color, width):
    d.line(pts, fill=color, width=width)
    r = width // 2
    for p in pts:
        d.ellipse([p[0]-r, p[1]-r, p[0]+r, p[1]+r], fill=color)

# Main trunk then a rounded branch that rejoins toward the top endpoint.
main = [(280, 790), (280, 490)] + bezier((280, 490), (280, 375), (370, 325), (485, 325))[1:] + [(710, 325)]
stroke(main, CREAM, 62)
branch = [(280, 555)] + bezier((280, 555), (280, 650), (360, 688), (470, 688))[1:] + [(645, 688)]
stroke(branch, ORANGE, 58)

# Nodes. Orange tip plus cream terminals.
for cx, cy, r, color in [(280, 790, 93, CREAM), (710, 325, 88, CREAM), (645, 688, 90, ORANGE)]:
    d.ellipse([cx-r, cy-r, cx+r, cy+r], fill=color)
# Tiny dark centers on the two quiet terminal nodes.
for cx, cy, r in [(280, 790, 28), (710, 325, 25)]:
    d.ellipse([cx-r, cy-r, cx+r, cy+r], fill=(16, 43, 33, 255))

# Soft outer shadow from the background is unnecessary: keep the icon crisp at 16px.
img = img.resize((256, 256), Image.Resampling.LANCZOS)
img.save(os.path.join(OUT, 'gitrail-icon.png'))
ico_sizes = [(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)]
img.save(os.path.join(OUT, 'gitrail.ico'), format='ICO', sizes=ico_sizes)
print('icon written', os.path.join(OUT, 'gitrail.ico'))
