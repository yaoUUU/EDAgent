"""Interpret bounded PDF glyph evidence for static Excel cell presentation."""
import ast
from collections import Counter
from math import isfinite
import re
from statistics import median
from unicodedata import normalize

from pdfminer.pdftypes import resolve1

SLOT_TEXT = re.compile(r"[□○◯◇▢＿_ ]+")
REQUIREMENTS = (re.compile(r"(?:1[.、]?)?设计要求"), re.compile(r"(?:2[.、]?)?规范规定"))
WEIGHT = re.compile(r"bold|demi|heavy|(?:^|[- ])black|粗体|粗黑", re.I)


def compact(text):
    return "".join(text.split())


def font_name(name):
    if not isinstance(name, str):
        return ""
    if name.startswith(("b'", 'b"')) and len(name) < 256:
        try:
            name = ast.literal_eval(name).decode("gb18030")
        except (ValueError, SyntaxError, UnicodeError, AttributeError):
            return ""
    return re.sub(r"^[A-Z]{6}\+", "", name)


def placeholder_glyphs(pdf, fragments, evidence):
    """Recover characters outside the grid only in an inventory-bound placeholder line."""
    refs = {(r["relatedCandidateId"], r["physicalPage"], tuple(r["boundingBox"]))
            for r in evidence if r["evidenceType"] == "placeholder" and r.get("relatedCandidateId")
            and r.get("boundingBox")}
    for fragment in fragments:
        for line in fragment["lines"]:
            box = line["boundingBox"]
            if (fragment["candidateId"], line["physicalPage"], tuple(box)) not in refs or not SLOT_TEXT.fullmatch(line["text"]):
                continue
            page = pdf.pages[line["physicalPage"] - 1]
            unit = resolve1(page.page_obj.attrs.get("UserUnit", 1))
            if not isinstance(unit, (int, float)) or not 0 < unit <= 75000:
                continue
            left, top = page.mediabox[:2]
            found = []
            for char in page.chars:
                text = char["text"]
                if not text.strip() or not SLOT_TEXT.fullmatch(text):
                    continue
                x0, y0, x1, y1 = ((char[k] - origin) * unit for k, origin in
                                   zip(("x0", "top", "x1", "bottom"), (left, top, left, top), strict=True))
                if box[0] <= (x0 + x1) / 2 <= box[2] and box[1] <= (y0 + y1) / 2 <= box[3]:
                    found.append(dict(text=text, boundingBox=[x0, y0, x1, y1],
                                      fontName=font_name(char.get("fontname")), fontSize=char["size"] * unit))
            found.sort(key=lambda g: g["boundingBox"][0])
            if compact(line["text"]) == "".join(g["text"] for g in found):
                line["slotGlyphs"] = found
            page.close()


def numbered_requirements(text):
    words = [normalize("NFKC", compact(line)) for line in text.splitlines()]
    return len(words) == len(REQUIREMENTS) and all(pattern.fullmatch(word) for pattern, word in zip(REQUIREMENTS, words))


def glyph_lines(glyphs):
    groups = []
    for glyph in sorted(glyphs, key=lambda g: (g["boundingBox"][1] + g["boundingBox"][3]) / 2):
        center = (glyph["boundingBox"][1] + glyph["boundingBox"][3]) / 2
        if not groups or center - groups[-1][0] > 2.2:
            groups.append((center, []))
        groups[-1][1].append(glyph)
    return [sorted(group, key=lambda g: g["boundingBox"][0]) for _, group in groups]


def split_header(text, glyphs):
    """Find two visual text blocks in one cell with no reliable dividing line."""
    lines = text.split("\n")
    labels = [i for i, line in enumerate(lines) if re.fullmatch(r"验收项目(?:应符合)?", compact(line))]
    if len(lines) != 3 or len(labels) != 1:
        return None
    label, = labels
    right = [i for i in range(len(lines)) if i != label]
    groups = glyph_lines(glyphs)
    if not numbered_requirements("\n".join(lines[i] for i in right)) or len(groups) != len(lines):
        return None
    if any(compact(line) != "".join(g["text"] for g in group) for line, group in zip(lines, groups, strict=True)):
        return None
    left_end = max(g["boundingBox"][2] for g in groups[label])
    right_start = min(g["boundingBox"][0] for i in right for g in groups[i])
    if right_start - left_end < 4:
        return None
    return left_end, right_start, [([label], groups[label]), (right, [g for i in right for g in groups[i]])]


def paired_signoff(text, glyphs, signature):
    """Require two distinct signers above two dates, all corroborated by source glyphs."""
    lines = text.split("\n")
    groups = glyph_lines(glyphs)
    if (len(lines) != 3 or len(groups) != 3 or not compact(lines[0]).endswith(("结论：", "结论:"))
            or compact(lines[2]) != "年月日年月日" or len(groups[2]) != 6
            or any(compact(line) != "".join(g["text"] for g in group)
                   for line, group in zip(lines, groups, strict=True))):
        return None
    _, labels, dates = groups
    size = median(g["boundingBox"][3] - g["boundingBox"][1] for g in glyphs)
    if size <= 0:
        return None

    def gap(group, i):
        return group[i]["boundingBox"][0] - group[i - 1]["boundingBox"][2]

    cuts = [i for i in range(1, len(labels)) if gap(labels, i) >= size * 2]
    if len(cuts) != 1 or gap(dates, 3) < size * 2:
        return None
    cut, = cuts
    if (dates[3]["boundingBox"][0] < labels[cut]["boundingBox"][0] - size
            or dates[0]["boundingBox"][0] < labels[0]["boundingBox"][0] - size):
        return None
    if not (max(labels[cut - 1]["boundingBox"][2], dates[2]["boundingBox"][2]) + size
            < min(labels[cut]["boundingBox"][0], dates[3]["boundingBox"][0])):
        return None
    blocks = []
    for index, split in ((1, cut), (2, 3)):
        line = lines[index]
        positions = [i for i, char in enumerate(line) if not char.isspace()]
        if len(positions) != len(groups[index]):
            return None
        offset = positions[split]
        for start, end, group in ((0, offset, groups[index][:split]), (offset, len(line), groups[index][split:])):
            value = line[start:end].strip()
            if index == 1 and not any(m.end() == len(value) for m in signature.finditer(value)):
                return None
            blocks.append((index, start, end, group))
    return size, groups[0], blocks


def rgb(glyph):
    value = glyph.get("color")
    space = glyph.get("colorSpace")
    if space not in (None, "DeviceGray", "DeviceRGB", "DeviceCMYK"):
        return None
    if isinstance(value, (int, float)):
        value = [value] * 3
    if isinstance(value, list) and len(value) == 1:
        value = value * 3
    if isinstance(value, list) and len(value) == 4 and value[:3] == [0, 0, 0] and value[3] == 1:
        return "000000"
    if not isinstance(value, list) or len(value) != 3 or not all(
            isinstance(v, (int, float)) and isfinite(v) and 0 <= v <= 1 for v in value):
        return None
    return "".join(f"{round(v * 255):02X}" for v in value)


def apply_style(cell, glyphs, box):
    """Transfer uniform glyph properties once the full source text is accounted for."""
    non_black = any(g.get("color") is not None and rgb(g) != "000000" for g in glyphs)
    if not glyphs or Counter(compact(cell["text"])) != Counter(compact("".join(g["text"] for g in glyphs))):
        return non_black
    style = cell["style"]
    colors = {rgb(g) for g in glyphs}
    if len(colors) == 1 and None not in colors:
        color, = colors
        if color != "000000":
            style["color"] = color
    sizes = [g["fontSize"] for g in glyphs if g.get("fontSize") is not None]
    weights = {bool(WEIGHT.search(font_name(g["fontName"]))) for g in glyphs if g.get("fontName")}
    if cell["role"] == "header":
        if len(weights) == 1:
            style["bold"], = weights
        left = min(g["boundingBox"][0] for g in glyphs) - box[0]
        right = box[2] - max(g["boundingBox"][2] for g in glyphs)
        tolerance = max(3, median(sizes) / 3) if sizes else 3
        if left >= -1 and right >= -1:
            if right - left > tolerance and left <= max(8, (right + left) * 0.4):
                style["align"] = "left"
                if left >= 3:
                    style["padLeft"] = True
            elif left - right > tolerance and right <= max(8, (right + left) * 0.4):
                style["align"] = "right"
    return (non_black and (len(colors) > 1 or None in colors) or
            bool(sizes and max(sizes) - min(sizes) >= 0.8) or
            (cell["role"] == "header" and len(weights) > 1))
