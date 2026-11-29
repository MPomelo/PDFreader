import os
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


fonts = Path(os.environ["WINDIR"]) / "Fonts"
english = ImageFont.truetype(str(fonts / "arial.ttf"), 37)
columns = ImageFont.truetype(str(fonts / "arial.ttf"), 18)
paper = Image.new("L", (1000, 1300), 255)
draw = ImageDraw.Draw(paper)
draw.text((85, 115), "Offline optical recognition", fill=0, font=english)
draw.text((85, 200), "Research data stays on this device.", fill=0, font=english)

low_resolution = Image.new("L", (550, 420), 244)
draw = ImageDraw.Draw(low_resolution)
for x, lines in [(34, ["Left column", "Alpha research", "Left conclusion"]),
                 (310, ["Right column", "Beta results", "Right conclusion"])]:
    for i, line in enumerate(lines):
        draw.text((x, 40 + 30 * i), line, fill=46, font=columns)

pages = [low_resolution]
if (fonts / "msyh.ttc").exists():
    chinese = ImageFont.truetype(str(fonts / "msyh.ttc"), 47)
    paper_zh = Image.new("L", paper.size, 255)
    ImageDraw.Draw(paper_zh).text((85, 115), "离线识别科研文档\n本地处理扫描论文", fill=0, font=chinese)
    pages.append(paper_zh)
paper.save(sys.argv[1], "PDF", resolution=144, save_all=True, append_images=pages)
