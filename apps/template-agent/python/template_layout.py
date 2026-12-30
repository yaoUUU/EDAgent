"""Geometry and evidence mapping for an admitted, ordered set of form fragments."""
from collections import Counter
from copy import deepcopy
from math import isfinite
import re
from statistics import mean
from unicodedata import east_asian_width


SIDES = ("left", "top", "right", "bottom")
KINDS = {"fixed", "input", "structural_blank", "unclassified_blank"}
ROLES = {"title", "code", "header", "body", "signature", "date", "note", "placeholder"}
DATE = re.compile(r"年\s*月\s*日")
SIGNATURE = re.compile(r"(?:员|工长|工程师|负责人|签字|签名|签章|盖章)\s*[:：]")
NOTE = re.compile(r"^(?:附?注(?:释)?\s*[:：]|注\s*[0-9一二三四五六七八九十]+[：:、.．])")


def need(condition, message):
    if not condition:
        raise ValueError(message)


def span(cell):
    r, c = cell["row"], cell["column"]
    return r, c, r + cell["rowSpan"], c + cell["columnSpan"]


def source_cell(fragment, cell):
    return dict(physicalPage=fragment["physicalPage"], fragmentId=fragment["fragmentId"],
                cellId=cell["cellId"], boundingBox=cell["boundingBox"], text=cell["text"])


def axes(fragments):
    # Lab's bounded edge clustering, with a local coordinate frame and a guard
    # against collapsing two edges from the same fragment.
    width = fragments[0]["grid"]["X"][-1] - fragments[0]["grid"]["X"][0]
    points = []
    for index, fragment in enumerate(fragments):
        x = fragment["grid"]["X"]
        need(len(x) >= 2 and all(isfinite(a) and a < b for a, b in zip(x, x[1:])), "Invalid source X axis")
        points.extend(((v - x[0]) * width / (x[-1] - x[0]), index, i) for i, v in enumerate(x))
    groups = []
    for position, index, i in sorted(points):
        if (not groups or position - groups[-1][0][0] > 0.8
                or any(index == other for _, other, _ in groups[-1])):
            groups.append([])
        groups[-1].append((position, index, i))
    lookup = {(index, i): group for group, members in enumerate(groups) for _, index, i in members}
    return [mean(p for p, _, _ in members) for members in groups], [
        [lookup[index, i] for i in range(len(fragment["grid"]["X"]))] for index, fragment in enumerate(fragments)
    ]


def edges_for(cell, edges):
    left, top, right, bottom = cell["boundingBox"]
    result = {}
    for side, orth, start, stop, orientation in (
        ("left", left, top, bottom, "v"), ("right", right, top, bottom, "v"),
        ("top", top, left, right, "h"), ("bottom", bottom, left, right, "h"),
    ):
        axis, along = (0, 1) if orientation == "v" else (1, 0)
        segments = sorted((max(start, e["boundingBox"][along]), min(stop, e["boundingBox"][along + 2]))
                          for e in edges if e["orientation"] == orientation
                          and abs(e["boundingBox"][axis] - orth) <= 3.1
                          and e["boundingBox"][along] < stop and e["boundingBox"][along + 2] > start)
        reach = start
        for a, b in segments:
            if a > reach + 3.1:
                break
            reach = max(reach, b)
        if segments and reach >= stop - 3.1:
            result[side] = "thin"
    return result


def make_cell(row, column, rows, columns, text, kind, role, sources, *, borders=None, editable=None, size=9, align=None):
    return dict(row=row, column=column, rowSpan=rows, columnSpan=columns, text=text, kind=kind, role=role,
                editable=kind != "fixed" or role in {"signature", "date"} if editable is None else editable,
                borders=borders or {}, style=dict(fontName="宋体", fontSize=size, bold=role == "title",
                    align=align or ("left" if role in {"signature", "date", "note"} else "center"), wrap=True),
                sources=sources)


def readable_rows(cells, widths, rows):
    # Keep the PDF row minima, with enough height for fixed source line breaks
    # and any wraps introduced by the basic Excel font.
    for cell in cells:
        if not cell["text"]:
            continue
        r, c, q, p = span(cell)
        size = cell["style"]["fontSize"]
        usable = max(size, sum(widths[c - 1:p - 1]) - 5)
        lines = 0
        for text in cell["text"].split("\n"):
            lines += 1
            used = 0
            for char in text:
                advance = size * (1.04 if east_asian_width(char) in {"F", "W"} else 0.65)
                if cell["style"]["wrap"] and used and used + advance > usable:
                    lines += 1
                    used = 0
                used += advance
        height = lines * size * 1.28 + 4
        actual = sum(rows[r - 1:q - 1])
        if height > actual:
            extra = (height - actual) / (q - r)
            for row in range(r - 1, q - 1):
                rows[row] += extra


def section_lines(fragment, refs):
    """Use the whole bound source line, including prefixes excluded by inventory quotes."""
    own = [e for e in refs if e.get("relatedCandidateId") == fragment["candidateId"]]
    heading, codes, placeholders = {}, [], []
    for line in fragment["lines"]:
        for e in own:
            if e["physicalPage"] != line["physicalPage"] or e.get("boundingBox") != line["boundingBox"]:
                continue
            if e["evidenceType"] in {"title", "number"}:
                heading[line["physicalPage"], line["lineIndex"]] = line
            elif e["evidenceType"] == "code" and line not in codes:
                codes.append(line)
            elif e["evidenceType"] == "placeholder" and line not in placeholders:
                placeholders.append(line)
    return list(heading.values()), codes, placeholders


def adjacent_notes(fragment, refs):
    left, top, right, bottom = fragment["boundingBox"]
    out = []
    edge = bottom
    lines = (line for line in fragment["lines"] if line["physicalPage"] == fragment["physicalPage"])
    for line in sorted(lines, key=lambda line: line["boundingBox"][1]):
        a, b, c, d = line["boundingBox"]
        if b < bottom - 0.8 or a >= right or c <= left:
            continue
        if b > edge + 18:
            break
        text = line["text"].strip()
        bound = any(e["evidenceType"] == "context" and e["physicalPage"] == line["physicalPage"] and
                    e.get("boundingBox") == line["boundingBox"] and e.get("quote") == line["text"] for e in refs)
        if not NOTE.match(text) and not (bound and out):
            break
        out.append(line)
        edge = d
    return out


def row_entries(cells, indices, start, end):
    entries = {}
    for cell in cells:
        r, c, q, p = span(cell)
        if q <= start or r >= end:
            continue
        need(start <= r < q <= end, "Repeated header cuts through a source merge")
        entries[r - start, indices[c], q - start, indices[p]] = cell
    return entries


def align_blank_seam(previous, following, axis):
    """Return row-local bounds only for a complete blank continuation of a matching row."""
    if len(previous) < 2 or len(previous) != len(following) or any(c["text"] for c in following):
        return {}
    for band in (previous, following):
        if (any(c["rowSpan"] != 1 or not {"left", "right"} <= c["borders"].keys() for c in band)
                or any(span(a)[3] != b["column"] for a, b in zip(band, band[1:]))):
            return {}
    if (previous[0]["column"] != following[0]["column"] or span(previous[-1])[3] != span(following[-1])[3]
            or previous[0]["row"] + 1 != following[0]["row"]):
        return {}
    changes = {}
    for a, b in zip(previous, following, strict=True):
        l, r = span(a)[1::2]
        u, v = span(b)[1::2]
        tolerance = min(3.1, 0.08 * min(axis[r-1] - axis[l-1], axis[v-1] - axis[u-1]))
        if max(abs(axis[l-1] - axis[u-1]), abs(axis[r-1] - axis[v-1])) > tolerance:
            return {}
        if (l, r) != (u, v):
            changes[b["sources"][0]["cellId"]] = (l, r)
    return changes


def expand_signoff(base, evidence, divider, x, position, fidelity, height):
    """Expand a full-width source row while preserving the outside border and source offsets."""
    size, heading, blocks = evidence
    row, left, _, right = span(base)
    source, = base["sources"]
    lines = source["text"].split("\n")
    parts = []
    head_y = min(g["boundingBox"][1] for g in heading)
    sign_y = min(g["boundingBox"][1] for g in blocks[0][3])
    date_y = min(g["boundingBox"][1] for g in blocks[2][3])
    minimum = base["style"]["fontSize"] * 1.28 + 4
    head_height = max(minimum, sign_y - head_y)
    sign_height = max(minimum, date_y - sign_y)
    heights = [head_height, sign_height, max(minimum, height - head_height - sign_height)]

    def part(index, start, end, group, a, b, role):
        ref = dict(source, textLineIndices=[index], lineRange=[start, end])
        value = lines[index][start:end].strip()
        borders = {s: v for s, v in base["borders"].items() if
                   (s == "top" and index == 0 or s == "bottom" and index == 2 or
                    s == "left" and a == left or s == "right" and b == right)}
        cell = make_cell(row + index, a, 1, b - a, value, "fixed", role, [ref],
                         borders=borders, editable=True, align="center" if role == "date" else "left")
        fidelity.apply_style(cell, group, source["boundingBox"])
        if role == "date":
            cell["style"].update(vertical="top", spacedDate=True)
        else:
            inset = position(group[0]["boundingBox"][0]) - x[a - 1]
            cell["style"]["leadingSpaces"] = min(4, max(0, round(inset / (size / 2))))
            if index == 0:
                cell["style"]["vertical"] = "top"
        parts.append(cell)

    part(0, 0, len(lines[0]), heading, left, right, "body")
    for i, (a, b) in enumerate(((left, divider), (divider, right))):
        part(*blocks[i], a, b, "signature")
        date = blocks[i + 2]
        group = date[3]
        center = position((group[0]["boundingBox"][0] + group[-1]["boundingBox"][2]) / 2)
        # Center the date under its signer, allowing a leading border-only spacer.
        start = min((j for j in range(a, b) if x[b-1] - x[j-1] >= 6 * size),
                    key=lambda j: abs((x[j-1] + x[b-1]) / 2 - center), default=a)
        if start > a:
            borders = {s: v for s, v in base["borders"].items() if s == "bottom" or s == "left" and a == left}
            parts.append(make_cell(row + 2, a, 1, start - a, "", "structural_blank", "body", [],
                                   borders=borders, editable=False))
        part(*date, start, b, "date")
    return parts, heights


def reconstruct(payload, fidelity):
    fragments, refs, plan = payload["fragments"], payload["evidence"], payload["plan"]
    need(bool(fragments), "No authorized fragments")
    axis, maps = axes(fragments)
    x = axis.copy()
    width = axis[-1]
    by_id = {f["fragmentId"]: i for i, f in enumerate(fragments)}
    use = {}
    warnings = []
    rows, cells, outputs, joins = [], [], {}, {}
    notes = {}
    omitted = {}
    header_ranges = set()

    def warn(code, detail, sources=None):
        warnings.append(dict(code=code, detail=detail, **({"sources": sources} if sources else {})))

    def locate(ref):
        i = by_id.get(ref["fragmentId"])
        need(i is not None, "Plan references an unknown fragment")
        fragment = fragments[i]
        cell = next((c for c in fragment["grid"]["cells"] if c["cellId"] == ref["cellId"]), None)
        need(cell is not None, "Plan references an unknown source cell")
        return i, fragment, cell

    def key(ref):
        return ref["fragmentId"], ref["cellId"]

    def append_row(height):
        rows.append(height)
        return len(rows)

    furniture = []
    for fragment in fragments:
        heading, codes, slots = section_lines(fragment, refs)
        note_lines = adjacent_notes(fragment, refs)
        notes[fragment["fragmentId"]] = {line["lineIndex"]: line for line in note_lines}
        furniture.append((heading, codes, slots))
    for suggestion in plan.get("notes", []):
        for fragment in fragments:
            if fragment["physicalPage"] != suggestion["physicalPage"]:
                continue
            line = next((line for line in fragment["lines"] if line["physicalPage"] == suggestion["physicalPage"] and
                         line["lineIndex"] == suggestion["lineIndex"]), None)
            left, _, right, bottom = fragment["boundingBox"]
            next_top = min((f["boundingBox"][1] for f in fragments if f["physicalPage"] == fragment["physicalPage"]
                            and f["boundingBox"][1] >= bottom), default=bottom + 90)
            if line and bottom - 0.8 <= line["boundingBox"][1] < next_top and (
                    line["boundingBox"][0] < right and line["boundingBox"][2] > left):
                notes[fragment["fragmentId"]][line["lineIndex"]] = line
                break
        else:
            raise ValueError("Note must reference a located source line below an authorized fragment")

    def position(fragment, v):
        left, _, right, _ = fragment["boundingBox"]
        return width * (v - left) / (right - left)

    def reserve(v):
        near = min(x, key=lambda p: abs(v - p))
        if abs(v - near) <= 0.8:
            return near
        x.append(v)
        return v

    slots_by_fragment = []
    for fragment, (_, codes, slots) in zip(fragments, furniture, strict=True):
        ends = []
        for line in slots:
            glyphs = line.get("slotGlyphs", [])
            if (1 <= len(glyphs) <= 20 and len(codes) == len(slots) == 1 and
                    line["physicalPage"] == codes[0]["physicalPage"] == fragment["physicalPage"] and
                    codes[0]["boundingBox"][2] <= line["boundingBox"][0] + 1):
                sizes = [g["fontSize"] for g in glyphs]
                bounds = [(position(fragment, g["boundingBox"][0]), position(fragment, g["boundingBox"][2]))
                          for g in glyphs]
                if (all(isfinite(size) and 1 <= size <= 100 for size in sizes) and bounds[0][0] > 1.6
                        and bounds[-1][1] <= width + max(sizes)
                        and all(right - left >= 3 for left, right in bounds)
                        and all(b[0] >= a[1] - 0.8 for a, b in zip(bounds, bounds[1:]))):
                    for i in range(1, len(bounds)):
                        a, b = bounds[i-1], bounds[i]
                        if b[0] < a[1]:
                            middle = (b[0] + a[1]) / 2
                            bounds[i-1], bounds[i] = (a[0], middle), (middle, b[1])
                    ends.append((line, [(g, reserve(a), reserve(b)) for g, (a, b) in
                                        zip(glyphs, bounds, strict=True)]))
                    continue
            ends.append((line, []))
        slots_by_fragment.append(ends)

    glyphs_by_fragment = []
    splits = {}
    signoffs = {}
    for fragment in fragments:
        glyphs = {}
        for g in fragment["primitives"]["glyphs"]:
            if g["cellId"] and g["text"].strip():
                glyphs.setdefault(g["cellId"], []).append(g)
        glyphs_by_fragment.append(glyphs)
        for raw in fragment["grid"]["cells"]:
            if len(DATE.findall(raw["text"])) == 2 and len(SIGNATURE.findall(raw["text"])) >= 2:
                evidence = fidelity.paired_signoff(raw["text"], glyphs.get(raw["cellId"], []), SIGNATURE)
                if (evidence and raw["rowSpan"] == 1 and raw["column"] == 0
                        and raw["columnSpan"] == len(fragment["grid"]["X"]) - 1):
                    size, _, blocks = evidence
                    start = position(fragment, blocks[1][3][0]["boundingBox"][0])
                    lower = position(fragment, max(blocks[i][3][-1]["boundingBox"][2] for i in (0, 2)))
                    upper = position(fragment, blocks[3][3][0]["boundingBox"][0])
                    divider = max((v for v in x if lower < v <= min(start, upper) and start - v <= 1.5 * size),
                                  default=None)
                    if divider is None:
                        divider = reserve(min(start, upper) - size / 2)
                    if lower < divider <= min(start, upper) and 0 < divider < width:
                        signoffs[fragment["fragmentId"], raw["cellId"]] = (fragment, evidence, divider)
                        continue
                warn("signoff_layout_review", "双签署与日期的字形或分区不明确，保留原格，请核对左右位置。",
                     [source_cell(fragment, raw)])
            if "验收项目" not in raw["text"]:
                continue
            split = fidelity.split_header(raw["text"], glyphs.get(raw["cellId"], []))
            if split:
                start, end, blocks = split
                a, b = position(fragment, start), position(fragment, end)
                # Prefer a column boundary already used by the form body.
                divider = min((v for v in x if a + 1 <= v <= b - 1),
                              key=lambda v: abs(v - (a + b) / 2), default=None)
                if divider is None:
                    divider = reserve((a + b) / 2)
                splits[fragment["fragmentId"], raw["cellId"]] = (divider, (start + end) / 2, blocks)
            elif "设计要求" in raw["text"] and "规范规定" in raw["text"]:
                warn("header_layout_review", "表头原稿字形不足以确定左右分区，已保留原字和现有合并范围。",
                     [source_cell(fragment, raw)])

    x.sort()
    maps = [[x.index(axis[k]) for k in mapping] for mapping in maps]
    columns = len(x) - 1
    need(0 < columns <= 16384, "Excel column limit exceeded")

    for mark in plan.get("cells", []):
        _, _, raw = locate(mark)
        k = key(mark)
        need(k not in use and ("kind" in mark or "role" in mark), "Duplicate or empty cell classification")
        kind = mark.get("kind")
        need(kind is None or (kind in KINDS and (kind == "fixed") == bool(raw["text"])),
             "Cell kind contradicts source text")
        role = mark.get("role")
        need(role is None or role in {"header", "body", "signature", "date", "note"}, "Invalid grid cell role")
        need(role not in {"signature", "date", "note"} or raw["text"] or kind == "input",
             "Blank signature/date/note requires explicit input classification")
        use[k] = mark

    for repeated in plan.get("repeatedHeaders", []):
        a, b = by_id.get(repeated["originalFragmentId"]), by_id.get(repeated["repeatedFragmentId"])
        start, count = repeated["originalRow"], repeated["rowCount"]
        need(a is not None and b == a + 1 and b not in omitted and start >= 0 and count >= 1 and
             start + count <= fragments[a]["grid"]["rowCount"] and count < fragments[b]["grid"]["rowCount"],
             "Repeated header selection is outside adjacent fragments")
        need(not (a in omitted and start < omitted[a][0]), "Repeated header cannot map to an omitted source row")
        original = row_entries(fragments[a]["grid"]["cells"], maps[a], start, start + count)
        duplicate = row_entries(fragments[b]["grid"]["cells"], maps[b], 0, count)
        need(original.keys() == duplicate.keys() and any(c["text"] for c in original.values()) and
             all(original[k]["text"] == duplicate[k]["text"] for k in original),
             "Repeated header text or geometry differs")
        need(not any(SIGNATURE.search(c["text"]) or DATE.search(c["text"]) or NOTE.match(c["text"])
                     for c in original.values()), "Repeated header contains signing or note text")
        for k, raw in duplicate.items():
            mark = use.get((fragments[b]["fragmentId"], raw["cellId"]))
            before = use.get((fragments[a]["fragmentId"], original[k]["cellId"]), {})
            need(not mark or all(mark.get(field) == before.get(field) for field in ("kind", "role")),
                 "Repeated header would discard a source cell classification")
        omitted[b] = (count, start, {d["cellId"]: original[k]["cellId"] for k, d in duplicate.items()})
        header_ranges.update((a, row) for row in range(start, start + count))
        warn("repeated_header_consolidated", repeated["reason"],
             [source_cell(fragments[b], d) for d in duplicate.values()])

    def add_line(line, kind, role, column=1, count=columns, align=None, size=9, text=None, borders=None, row=None):
        value = line["text"] if text is None else text
        row = row if row is not None else append_row(max(13, line["boundingBox"][3] - line["boundingBox"][1] + 4))
        cell = make_cell(row, column, 1, count, value, kind, role, [line], size=size, align=align, borders=borders)
        cells.append(cell)
        return cell

    form_rows = []
    seam_adjustments = {}
    check_columns = []
    for i, fragment in enumerate(fragments):
        heading, codes, _ = furniture[i]
        for line in heading:
            add_line(line, "fixed", "title", size=11)
        slots = slots_by_fragment[i]
        if len(codes) == len(slots) == 1 and slots[0][1]:
            line, positioned = slots[0]
            split = x.index(positioned[0][1])
            row = append_row(max(16, line["boundingBox"][3] - line["boundingBox"][1] + 3))
            add_line(codes[0], "fixed", "code", 1, split, "right", row=row)
            for index, (glyph, left, right) in enumerate(positioned):
                a, b = x.index(left), x.index(right)
                placeholder = {k: v for k, v in line.items() if k != "slotGlyphs"}
                placeholder.update(glyphIndex=index, glyph=glyph["text"], slotBoundingBox=glyph["boundingBox"])
                cell = add_line(placeholder, "input", "placeholder", a + 1, b - a, text="",
                                size=round(glyph["fontSize"], 2), row=row)
                cell["placeholderText"] = glyph["text"]
                cell["style"].update(fontName=glyph["fontName"] or "宋体", wrap=False)
        else:
            for line in codes:
                add_line(line, "fixed", "code", align="right")
            for line, _ in slots:
                source = {k: v for k, v in line.items() if k != "slotGlyphs"}
                add_line(source, "fixed", "placeholder", align="right")
                warn("placeholder_review", "占位符保留原字，请核对是否为填写位及与编号的关系。", [source])

        grid = fragment["grid"]
        skip, repeat_start, copies = omitted.get(i, (0, 0, {}))
        current_rows = form_rows[i-1][repeat_start:repeat_start + skip] if skip else []
        current_rows = current_rows.copy()
        current_rows.extend(append_row(b - a) for a, b in zip(grid["Y"][skip:], grid["Y"][skip + 1:]))
        form_rows.append(current_rows)
        if i and not heading and not codes:
            warn("untitled_continuation", "按已确认组成片段顺序还原无标题续页，请核对分组范围及页界。")
        if i and abs((grid["X"][-1] - grid["X"][0]) - width) > 3:
            warn("page_width_alignment", "片段外框宽度不同，按各片段左右边界归一化，请核对横向对齐。")

        row_text = {}
        for raw in grid["cells"]:
            row_text.setdefault(raw["row"], []).append(raw)
            if re.fullmatch(r"(?:最小[／/]实际抽样数量|检查记录|检查结果|实测值|验收记录)", re.sub(r"\s+", "", raw["text"])):
                _, c, _, p = span(raw)
                if raw["text"] != "检查结果" or len(row_text[raw["row"]]) > 1:
                    check_columns.append((maps[i][c], maps[i][p]))
        missing_borders = []
        styled_sources = []
        header_rows = {r for r, entries in row_text.items() if any("验收项目" in raw["text"] for raw in entries)
                       and any(fidelity.compact(raw["text"]) == "检查记录" for raw in entries)}
        glyphs = glyphs_by_fragment[i]
        for raw in grid["cells"]:
            r, c, q, p = span(raw)
            ref = source_cell(fragment, raw)
            if r < skip:
                base = outputs[(fragments[i - 1]["fragmentId"], copies[raw["cellId"]])]
                base["sources"].append(ref)
                outputs[key(ref)] = base
                continue
            row = current_rows[r]
            need(q <= len(current_rows) and current_rows[q - 1] - row + 1 == q - r, "Invalid source row mapping")
            left, right = maps[i][c], maps[i][p]
            contents = raw["text"]
            role = ("signature" if SIGNATURE.search(contents) else "date" if DATE.search(contents)
                    else "note" if NOTE.match(contents) else "header" if (i, r) in header_ranges or r in header_rows
                    or ("验收项目" in contents or "检查记录" == contents) else "body")
            kind = "fixed"
            if not contents:
                prior = next((prev["text"] for prev in row_text[r]
                              if prev["column"] + prev["columnSpan"] == c), "")
                if right > left and any(a <= left < right <= b for a, b in check_columns):
                    kind = "input"
                elif re.search(r"工程名称|单位|负责人|检验批|依据|施工部位", re.sub(r"\s+", "", prior)):
                    kind = "input"
                else:
                    kind = "unclassified_blank"
            mark = use.get(key(ref), {})
            kind, role = mark.get("kind", kind), mark.get("role", role)
            borders = edges_for(raw, fragment["primitives"]["edges"])
            if len(borders) < 4:
                missing_borders.append(ref)
            cell = make_cell(row, left + 1, q - r, right - left, contents, kind, role, [ref], borders=borders)
            if fidelity.apply_style(cell, glyphs.get(raw["cellId"], []), raw["boundingBox"]):
                styled_sources.append(ref)
            cells.append(cell)
            outputs[key(ref)] = cell
        if (i and not skip and not heading and not codes and not slots
                and fragment["physicalPage"] == fragments[i-1]["physicalPage"] + 1
                and not any(j["lower"]["fragmentId"] == fragment["fragmentId"] for j in plan.get("joins", []))):
            previous = fragments[i - 1]

            def band(f, row):
                return sorted((outputs[f["fragmentId"], c["cellId"]] for c in f["grid"]["cells"]
                               if c["row"] <= row < c["row"] + c["rowSpan"]), key=lambda c: c["column"])

            before = band(previous, previous["grid"]["rowCount"] - 1)
            after = band(fragment, 0)
            changes = align_blank_seam(before, after, x)
            if changes:
                seam_adjustments[i] = changes
                for cell_id, (start, end) in changes.items():
                    outputs[fragment["fragmentId"], cell_id].update(column=start, columnSpan=end - start)
            elif after and all(not c["text"] for c in after) and (
                    [span(c)[1::2] for c in before] != [span(c)[1::2] for c in after]):
                warn("blank_seam_review", "续页空白行与上页分区不完全匹配，保留原列边。", [c["sources"][0] for c in after])
        if missing_borders:
            warn("partial_border_evidence", "部分格边缺少完整水平或垂直线段，已记录对应原稿格。", missing_borders)
        if styled_sources:
            warn("mixed_glyph_style", "字形颜色或字号有变化，请核对颜色、上下标和局部样式。", styled_sources)
        if fragment["primitives"]["images"] or any(e["orientation"] is None for e in fragment["primitives"]["edges"]):
            warn("graphic_evidence", "原稿含图片或非轴向线段，请核对复杂图形。", [
                dict(physicalPage=fragment["physicalPage"], boundingBox=g["boundingBox"], fragmentId=fragment["fragmentId"])
                for g in [*fragment["primitives"]["images"], *[e for e in fragment["primitives"]["edges"]
                    if e["orientation"] is None]]])
        for line in sorted(notes[fragment["fragmentId"]].values(), key=lambda item: item["lineIndex"]):
            add_line(line, "fixed", "note")

    for join in plan.get("joins", []):
        a, f, raw_a = locate(join["upper"])
        b, g, raw_b = locate(join["lower"])
        upper, lower = outputs[key(join["upper"])], outputs[key(join["lower"])]
        u, left, q, right = span(upper)
        v, other_left, end, other_right = span(lower)
        if id(upper) in joins:
            _, _, raw_a = locate(joins[id(upper)])
            a = by_id[joins[id(upper)]["fragmentId"]]
            f = fragments[a]
        need(b == a + 1 and q == v and left == other_left and right == other_right and
             raw_a["row"] + raw_a["rowSpan"] == f["grid"]["rowCount"] and raw_b["row"] == 0 and
             b not in omitted and len(lower["sources"]) == 1 and lower in cells,
             "Cross-page cell join requires matching adjacent seam bounds")
        need(not (upper["text"] == lower["text"] and upper["text"]), "Duplicate seam text requires review")
        if upper["text"] and lower["text"] and upper["style"].get("color") != lower["style"].get("color"):
            upper["style"].pop("color", None)
            warn("mixed_glyph_style", "跨页合并格的原稿文字颜色不同，请核对局部样式。",
                 upper["sources"] + lower["sources"])
        elif not upper["text"] and lower["style"].get("color"):
            upper["style"]["color"] = lower["style"]["color"]
        upper["rowSpan"] = end - u
        upper["text"] = "\n".join(text for text in (upper["text"], lower["text"]) if text)
        upper["role"] = next((cell["role"] for cell in (upper, lower) if cell["role"] in {"signature", "date"}), upper["role"])
        upper["kind"] = "fixed" if upper["text"] else ("input" if "input" in (upper["kind"], lower["kind"])
            else "structural_blank" if upper["kind"] == lower["kind"] == "structural_blank" else "unclassified_blank")
        upper["editable"] = upper["kind"] in {"input", "unclassified_blank"} or upper["role"] in {"signature", "date"}
        upper["borders"] = {side: "thin" for side in SIDES if (side == "top" and side in upper["borders"] or
            side == "bottom" and side in lower["borders"] or side in {"left", "right"} and
            side in upper["borders"] and side in lower["borders"])}
        upper["sources"].extend(lower["sources"])
        cells.remove(lower)
        outputs[key(join["lower"])] = upper
        joins[id(upper)] = join["lower"]
        warn("cross_page_cell_join", join["reason"], upper["sources"].copy())

    for suggestion in plan.get("reviews", []):
        _, fragment, cell = locate(suggestion)
        warn("manual_review", suggestion["reason"], [source_cell(fragment, cell)])

    for source_key, (divider, source_divider, blocks) in splits.items():
        base = outputs.get(source_key)
        if base is None or base["role"] != "header" or len(base["sources"]) != 1 or base not in cells:
            continue
        source, = base["sources"]
        col = x.index(divider) + 1
        left, right = span(base)[1::2]
        if not left < col < right:
            continue
        source_box = source["boundingBox"]
        parts = [(left, col, "right", "right", [*source_box[:2], source_divider, source_box[3]]),
                 (col, right, "left", "left", [source_divider, *source_box[1:]])]
        for (start, end, align, inner, box), (indices, evidence) in zip(parts, blocks, strict=True):
            part = deepcopy(base)
            part.update(column=start, columnSpan=end - start,
                        text="\n".join(source["text"].split("\n")[j] for j in indices))
            part["sources"][0]["textLineIndices"] = indices
            part["borders"].pop(inner, None)
            part["style"].pop("padLeft", None)
            part["style"].pop("color", None)
            fidelity.apply_style(part, evidence, box)
            part["style"]["align"] = align
            if align != "left":
                part["style"].pop("padLeft", None)
            cells.append(part)
        cells.remove(base)
    unknown = [c["sources"][0] for c in cells if c["kind"] == "unclassified_blank"]
    if unknown:
        warn("unclassified_blank", "空白仍保留可编辑，需人工区分填写位与结构性留白。", unknown)
    for c in cells:
        if c["kind"] == "structural_blank":
            c["editable"] = False
        if c["role"] == "signature" and DATE.search(c["text"]):
            c["containsDate"] = True
    counts = Counter((*key(s), i) for c in cells for s in c["sources"] if "cellId" in s
                     for i in s.get("textLineIndices", range(len(s["text"].split("\n")))))
    need(counts == Counter((f["fragmentId"], c["cellId"], i) for f in fragments for c in f["grid"]["cells"]
                           for i in range(len(c["text"].split("\n")))),
         "Source cell coverage mismatch")
    expanded_rows = {}
    print_group = None
    for source_key in sorted(signoffs, key=lambda k: outputs[k]["row"]):
        fragment, evidence, divider = signoffs[source_key]
        base = outputs[source_key]
        row = base["row"]
        if base["role"] != "signature" or len(base["sources"]) != 1 or base not in cells:
            warn("signoff_layout_review", "签署格涉及其他结构方案，保留方案结果。", base["sources"])
            continue
        parts, heights = expand_signoff(base, evidence, x.index(divider) + 1, x,
                                        lambda v: position(fragment, v), fidelity, rows[row-1])
        cells.remove(base)
        for cell in cells:
            if cell["row"] > row:
                cell["row"] += 2
        for mapping in form_rows:
            for j, value in enumerate(mapping):
                if value > row:
                    mapping[j] += 2
        cells.extend(parts)
        rows[row-1:row] = heights
        expanded_rows.setdefault(by_id[source_key[0]], {})[source_key[1]] = [row, row + 1, row + 2]
        if any(c["row"] == row - 1 and "综合评价" in fidelity.compact(c["text"]) for c in cells):
            print_group = [row - 1, row + 2]
    ordered = sorted(cells, key=lambda c: (c["row"], c["column"]))
    widths = [b - a for a, b in zip(x, x[1:])]
    readable_rows(ordered, widths, rows)
    for c in ordered:
        if c["rowSpan"] == 1 and rows[c["row"] - 1] > 409:
            warn("excel_row_height_limit", "单行文字超出 Excel 行高上限，请人工核对显示。", c["sources"])
    table = {**payload["table"], "fragments": [
        {**{k: v for k, v in f.items() if k not in {"grid", "primitives", "lines"}}, "excelRows": form_rows[i],
         **({"alignedCellColumns": seam_adjustments[i]} if i in seam_adjustments else {}),
         **({"expandedCellRows": expanded_rows[i]} if i in expanded_rows else {}),
         "columnEdges": [j + 1 for j in maps[i]], "sourceX": f["grid"]["X"], "sourceY": f["grid"]["Y"]}
        for i, f in enumerate(fragments)],
        "columnWidthsPt": widths, "rowHeightsPt": rows, "cells": ordered,
        "merges": [list(span(c)) for c in ordered if c["rowSpan"] > 1 or c["columnSpan"] > 1],
        "reviews": warnings}
    if print_group:
        table["printGroup"] = print_group
        # A4 with the writer's vertical margins. Avoid shrinking long forms to one sheet.
        if sum(rows) <= (842 - 72) * 1.2 and sum(widths) <= (595 - 108) * 1.2:
            table["fitToHeight"] = 1
        else:
            warn("signoff_print_review", "表格较长，已在综合评价前设置分页，请核对末页打印效果。")
    return dict(schemaVersion=1, source=payload["source"], admission=payload["admission"], table=table, plan=plan)
