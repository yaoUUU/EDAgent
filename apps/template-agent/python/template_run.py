"""Controlled entry point for reconstruction, workbook round-trip and comparison."""
import hashlib
from html import escape
import io
import json
from pathlib import Path
from runpy import run_path
from types import SimpleNamespace

from openpyxl import load_workbook
import pdfplumber


def save_json(path, value):
    with path.open("x", encoding="utf-8", newline="\n") as out:
        json.dump(value, out, ensure_ascii=False, allow_nan=False, indent=2)


def comparison(model, pdf_bytes, folder, book_path):
    t = model["table"]
    output = ["<!doctype html><html lang='zh-CN'><meta charset='UTF-8'>",
              "<title>原稿与 Excel 对照</title>",
              "<style>body{font:14px 'Microsoft YaHei',sans-serif;margin:24px;color:#172434}"
              "main{display:grid;grid-template-columns:1fr 1.2fr;gap:24px;align-items:start}"
              "section{min-width:0;overflow:auto}img{display:block;width:100%;height:auto}"
              "table{border-collapse:collapse;table-layout:fixed;width:100%;min-width:535px}"
              "td{padding:0 2px;white-space:pre-wrap;overflow-wrap:anywhere;text-align:center;vertical-align:middle}"
              ".fill{background:#eff7ff}.unknown{background:#fff6e2}"
              "@media(max-width:1000px){main{display:block}}</style>",
              f"<h1>{escape(t['tableNumber'] or '')} {escape(t['title'] or '')}</h1>",
              "<p>左侧为原始 PDF 局部，右侧为重新打开的 Excel 单元格预览。"
              "浅蓝为填写格，浅黄为空白用途待确认。悬停查看工作簿坐标和来源。"
              "请在 Excel 中核对实际显示和打印。</p><main><section><h2>原稿</h2>"]
    sizes = t["columnWidthsPt"]
    covered = set()
    starts = {}
    target = dict()
    for c in t["cells"]:
        starts[c["row"], c["column"]] = c
        for i in range(c["row"], c["row"] + c["rowSpan"]):
            for j in range(c["column"], c["column"] + c["columnSpan"]):
                covered.add((i, j))
        for s in c["sources"]:
            target.setdefault(s.get("fragmentId", s["physicalPage"]), []).append(s["boundingBox"])
    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        crops = [(f["physicalPage"], [f["boundingBox"], *target.get(f["fragmentId"], []),
                  *target.get(f["physicalPage"], [])]) for f in t["fragments"]]
        fragment_pages = {f["physicalPage"] for f in t["fragments"]}
        crops.extend((p, target[p]) for p in t["physicalPages"] if p not in fragment_pages and p in target)
        for index, (physical_page, boxes) in enumerate(sorted(crops, key=lambda crop: crop[0]), 1):
            page = pdf.pages[physical_page - 1]
            bounds = (max(page.bbox[0], min(b[0] for b in boxes) - 8), max(page.bbox[1], min(b[1] for b in boxes) - 8),
                      min(page.bbox[2], max(b[2] for b in boxes) + 8), min(page.bbox[3], max(b[3] for b in boxes) + 8))
            name = f"source-{index}.png"
            page.crop(bounds).to_image(resolution=150).save(folder / name)
            label = next((p["verified"] for p in t["printedPages"] if p["physicalPage"] == physical_page), None)
            caption = f"物理页 {physical_page}" + (f" · 印刷页 {label}" if label else "")
            output.append(f"<h3>{escape(caption)}</h3><img src='{name}' alt='{escape(caption)}'>")
    output.append("</section><section><h2>Excel 回读</h2><table><colgroup>")
    for width in sizes:
        output.append(f"<col style='width:{width/sum(sizes)*100:.3f}%'>")
    output.append("</colgroup>")
    workbook = load_workbook(book_path, data_only=False, keep_links=False)
    try:
        sheet = workbook.active
        for r, height in enumerate(t["rowHeightsPt"], 1):
            output.append(f"<tr style='height:{min(height, 409):.2f}pt'>")
            for i in range(1, len(sizes) + 1):
                c = starts.get((r, i))
                if c:
                    cell = sheet.cell(r, i)
                    details = [cell.coordinate] + [f"p{s['physicalPage']} {s.get('cellId', '')}" for s in c["sources"]]
                    colors = {"input": "fill", "unclassified_blank": "unknown"}
                    edges = ";".join(f"border-{side}:1px solid #566374" for side in c["borders"])
                    align = cell.alignment.horizontal
                    font = "bold" if cell.font.bold else "normal"
                    rgb = cell.font.color
                    color = f"#{rgb.rgb[-6:]}" if rgb and rgb.type == "rgb" else "#172434"
                    face = "Times New Roman" if cell.font.name == "Times New Roman" else "宋体"
                    wrap = "pre-wrap" if cell.alignment.wrap_text else "pre"
                    output.append(f"<td title='{escape(' · '.join(details))}' class='{colors.get(c['kind'], '')}' "
                                  f"rowspan='{c['rowSpan']}' colspan='{c['columnSpan']}' "
                                  f"style='text-align:{align};vertical-align:{'top' if cell.alignment.vertical == 'top' else 'middle'};"
                                  f"font-weight:{font};font-family:{face},serif;"
                                  f"font-size:{cell.font.sz}pt;color:{color};white-space:{wrap};{edges}'>"
                                  f"{escape(str(cell.value or ''))}</td>")
                elif (r, i) not in covered:
                    output.append("<td></td>")
            output.append("</tr>")
    finally:
        workbook.close()
    output.append("</table></section></main><h2>结构复核</h2><ul>")
    for warning in t["reviews"]:
        first = warning.get("sources", [])[:4]
        sample = "、".join(f"p{s['physicalPage']} {s.get('cellId', '')}" for s in first)
        tail = f"（{sample}）" if sample else ""
        output.append(f"<li>{escape(warning['detail'] + tail)}</li>")
    output.append("</ul></html>")
    (folder / "comparison.html").write_text("\n".join(output), encoding="utf-8")


def handle(request):
    folder = Path(request["folder"])
    model_path = folder / "structure.json"
    book_path = folder / "template.xlsx"
    data = json.loads((folder / "evidence-input.json").read_bytes())
    layout = run_path(str(Path(__file__).with_name("template_layout.py")))
    writer = run_path(str(Path(__file__).with_name("template_xlsx.py")))
    fidelity = SimpleNamespace(**run_path(str(Path(__file__).with_name("template_fidelity.py"))))
    checks, errors = {}, []
    stage = "source"
    model = None
    try:
        pdf_bytes = Path(request["pdfPath"]).read_bytes()
        if (len(pdf_bytes) != data["source"]["size"] or
                hashlib.sha256(pdf_bytes).hexdigest() != data["source"]["sha256"]):
            raise ValueError("Source PDF SHA-256 mismatch")
        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            if len(pdf.pages) != data["source"]["pageCount"]:
                raise ValueError("Source PDF physical page count differs")
            fidelity.placeholder_glyphs(pdf, data["fragments"], data["evidence"])
        stage = "structure"
        model = layout["reconstruct"](data, fidelity)
        save_json(model_path, model)
        stage = "write"
        writer["write_workbook"](model, book_path)
        stage = "validation"
        errors, checks = writer["verify_workbook"](model, book_path, data["fragments"])
    except Exception as exc:
        detail = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        errors.append(f"{stage}: {detail[:500]}")
    if model is not None and book_path.is_file() and not errors:
        try:
            comparison(model, pdf_bytes, folder, book_path)
        except Exception as exc:
            errors.append(f"comparison: {type(exc).__name__}")
    return dict(errors=errors, counts=checks, structure=model_path.is_file(), workbook=book_path.is_file(),
                comparison=(folder / "comparison.html").is_file())
