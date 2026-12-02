#!/usr/bin/env python3
"""生成 Excel / PowerPoint 解析器的测试样本。适用平台：Linux / macOS / Windows。

用法：
    python3 -m venv /tmp/office-venv
    /tmp/office-venv/bin/pip install xlwt openpyxl python-pptx pillow
    /tmp/office-venv/bin/python scripts/gen-office-fixtures.py

输出到 src/__tests__/fixtures/data/ ：
    office-sample.xlsx   openpyxl 生成
    office-sample.xls    xlwt 生成（含超过 8224 字节的共享字符串表，会被 CONTINUE 记录截断）
    office-sample.pptx   python-pptx 生成（标题、多级项目符号、表格、图片、备注）
    office-sample.ppt    手写二进制：增量保存过两次，用来验证只取最新版本
"""

from __future__ import annotations

import datetime
import io
import struct
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent.parent / "src" / "__tests__" / "fixtures" / "data"


def make_xlsx(path: Path) -> None:
    """openpyxl：百分比、日期、千分位、合并单元格、隐藏的行/列/工作表。"""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment

    wb = Workbook()
    ws = wb.active
    ws.title = "销售表"
    ws.merge_cells("A1:E1")
    ws["A1"] = "2024 年销售报表"
    ws["A1"].alignment = Alignment(horizontal="center")
    ws.append(["产品", "数量", "单价", "占比", "日期"])
    ws.append(["苹果", 120, 1234.5, 0.256, datetime.date(2024, 3, 15)])
    ws.append(["香蕉 & <梨>", 8, 0.1 + 0.2, 0.5, datetime.datetime(2024, 12, 31, 18, 30)])
    ws.append(["含换行\n的单元格", True, None, None, None])
    ws["C3"].number_format = "#,##0.00"
    ws["C4"].number_format = "General"
    ws["D3"].number_format = "0.0%"
    ws["D4"].number_format = "0%"
    ws["E3"].number_format = 'yyyy"年"m"月"d"日"'
    ws["E4"].number_format = "yyyy-mm-dd hh:mm"
    ws.append(["隐藏行", 1, 1, 1, 1])
    ws.row_dimensions[6].hidden = True
    ws["G2"] = "隐藏列"
    ws.column_dimensions["G"].hidden = True

    second = wb.create_sheet("Summary")
    second.append(["Total", "=SUM(B3:B4)"])
    second.append(["Note", "second sheet"])

    hidden = wb.create_sheet("Secret")
    hidden["A1"] = "不应该出现"
    hidden.sheet_state = "hidden"

    wb.create_sheet("空表")
    wb.save(path)


def make_xls(path: Path) -> None:
    """xlwt：BIFF8，共享字符串很多，会跨 CONTINUE 记录。"""
    import xlwt

    wb = xlwt.Workbook(encoding="utf-8")
    ws = wb.add_sheet("销售表")
    centered = xlwt.easyxf("align: horiz center")
    ws.write_merge(0, 0, 0, 4, "2024 年销售报表", centered)
    for col, name in enumerate(["产品", "数量", "单价", "占比", "日期"]):
        ws.write(1, col, name)
    ws.write(2, 0, "苹果")
    ws.write(2, 1, 120)
    ws.write(2, 2, 1234.5, xlwt.easyxf(num_format_str="#,##0.00"))
    ws.write(2, 3, 0.256, xlwt.easyxf(num_format_str="0.0%"))
    ws.write(2, 4, datetime.date(2024, 3, 15), xlwt.easyxf(num_format_str='yyyy"年"m"月"d"日"'))
    ws.write(3, 0, "香蕉 & <梨>")
    ws.write(3, 1, 8)
    ws.write(3, 2, 0.1 + 0.2)
    ws.write(3, 3, 0.5, xlwt.easyxf(num_format_str="0%"))
    ws.write(3, 4, datetime.datetime(2024, 12, 31, 18, 30), xlwt.easyxf(num_format_str="yyyy-mm-dd hh:mm"))
    ws.write(4, 0, True)
    ws.write(5, 0, "隐藏行")
    ws.row(5).hidden = True
    ws.write(1, 6, "隐藏列")
    ws.col(6).hidden = True

    big = wb.add_sheet("长表")
    # 800 条互不相同的字符串：共享字符串表远超 8224 字节，必然被 CONTINUE 截断，
    # 其中有中文（16 位）也有纯英文（8 位压缩），截断点会落在不同类型的字符串中间。
    for row in range(800):
        text = f"条目{row} 中文内容" if row % 2 == 0 else f"item {row} plain ascii text"
        big.write(row, 0, text)
        big.write(row, 1, row)

    secret = wb.add_sheet("Secret")
    secret.write(0, 0, "不应该出现")
    secret.visibility = 1
    wb.save(str(path))


def make_pptx(path: Path) -> None:
    """python-pptx：标题页、多级项目符号、表格、图片、备注。"""
    from PIL import Image
    from pptx import Presentation
    from pptx.util import Inches

    prs = Presentation()
    title = prs.slides.add_slide(prs.slide_layouts[0])
    title.shapes.title.text = "季度汇报"
    title.placeholders[1].text = "产品部 · 2024"
    title.notes_slide.notes_text_frame.text = "开场白：先讲结论。"

    content = prs.slides.add_slide(prs.slide_layouts[1])
    content.shapes.title.text = "要点"
    frame = content.placeholders[1].text_frame
    frame.text = "第一点"
    sub = frame.add_paragraph()
    sub.text = "第一点的细节"
    sub.level = 1
    frame.add_paragraph().text = "第二点 & <特殊字符>"

    table_slide = prs.slides.add_slide(prs.slide_layouts[5])
    table_slide.shapes.title.text = "数据表"
    table = table_slide.shapes.add_table(3, 2, Inches(1), Inches(2), Inches(6), Inches(1.5)).table
    for r, row in enumerate([["指标", "数值"], ["收入", "1,200"], ["成本", "800"]]):
        for c, value in enumerate(row):
            table.cell(r, c).text = value

    picture_slide = prs.slides.add_slide(prs.slide_layouts[5])
    picture_slide.shapes.title.text = "图片页"
    buffer = io.BytesIO()
    Image.new("RGB", (16, 16), (200, 30, 30)).save(buffer, "PNG")
    buffer.seek(0)
    picture_slide.shapes.add_picture(buffer, Inches(1), Inches(2), Inches(2), Inches(2))

    blank = prs.slides.add_slide(prs.slide_layouts[6])
    box = blank.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    box.text_frame.text = "没有标题的文本框"
    prs.save(path)


# ---------------------------------------------------------------- .ppt 手写

def record(ver: int, inst: int, rec_type: int, payload: bytes) -> bytes:
    return struct.pack("<HHI", ver | (inst << 4), rec_type, len(payload)) + payload


def text_atom(kind: int, text: str) -> bytes:
    header = record(0, 0, 0x0F9F, struct.pack("<I", kind))
    if all(ord(c) < 256 for c in text):
        return header + record(0, 0, 0x0FA8, text.encode("latin-1"))
    return header + record(0, 0, 0x0FA0, text.encode("utf-16le"))


def slide_container(boxes: list[str]) -> bytes:
    """幻灯片自己的绘图：每个文本框一个 ClientTextbox，再加一个引用大纲文字的占位符。"""
    shapes = b""
    for text in boxes:
        textbox = record(0xF, 0, 0xF00D, text_atom(4, text))
        shapes += record(0xF, 0, 0xF004, textbox)
    outline_ref = record(0xF, 0, 0xF00D, record(0, 0, 0x0F9E, struct.pack("<I", 0)))
    shapes += record(0xF, 0, 0xF004, outline_ref)
    drawing = record(0xF, 0, 0xF002, record(0xF, 0, 0xF003, shapes))
    return record(0xF, 0, 0x03EE, record(2, 0, 0x03EF, b"\0" * 24) + record(0xF, 0, 0x040C, drawing))


def document_container(slides: list[tuple[int, list[tuple[int, str]]]]) -> bytes:
    """slides: [(persistId, [(文字类型, 文字), ...])]"""
    entries = b""
    for slide_index, (persist_id, texts) in enumerate(slides):
        entries += record(0, 0, 0x03F3, struct.pack("<IIIII", persist_id, 0, len(texts), 256 + slide_index, 0))
        for kind, text in texts:
            entries += text_atom(kind, text)
    slide_list = record(0xF, 0, 0x0FF0, entries)
    # 母版的文字不应该出现在正文里
    master_list = record(0xF, 1, 0x0FF0, record(0, 0, 0x03F3, struct.pack("<IIIII", 99, 0, 1, 1, 0)) + text_atom(0, "单击此处编辑母版标题样式"))
    return record(0xF, 0, 0x03E8, record(1, 0, 0x03E9, b"\0" * 40) + slide_list + master_list)


def persist_directory(blocks: list[tuple[int, list[int]]]) -> bytes:
    payload = b""
    for first, offsets in blocks:
        payload += struct.pack("<I", first | (len(offsets) << 20))
        payload += b"".join(struct.pack("<I", offset) for offset in offsets)
    return record(0, 0, 0x1772, payload)


def user_edit(last_edit: int, directory_offset: int, doc_persist_id: int) -> bytes:
    payload = struct.pack("<IHBBIIIIHH", 0, 3, 0, 3, last_edit, directory_offset, doc_persist_id, 100, 1, 0)
    return record(0, 0, 0x0FF5, payload)


def build_ppt_stream() -> tuple[bytes, int]:
    """返回 (PowerPoint Document 流, 当前 UserEditAtom 的偏移)。

    第一次保存：两张幻灯片 A、B。第二次增量保存：幻灯片 B 的文字改了，旧版本仍留在文件里。
    """
    stream = b""
    doc_id, slide_a, slide_b = 1, 2, 3

    doc1_offset = len(stream)
    stream += document_container([
        (slide_a, [(0, "第一张：旧标题"), (5, "副标题行")]),
        (slide_b, [(0, "第二张：旧标题"), (1, "旧的要点")]),
    ])
    a1_offset = len(stream)
    stream += slide_container(["A 页的自由文本框"])
    b1_offset = len(stream)
    stream += slide_container([])
    dir1_offset = len(stream)
    stream += persist_directory([(doc_id, [doc1_offset, a1_offset, b1_offset])])
    edit1_offset = len(stream)
    stream += user_edit(0, dir1_offset, doc_id)

    doc2_offset = len(stream)
    stream += document_container([
        (slide_a, [(0, "第一张：旧标题"), (5, "副标题行")]),
        (slide_b, [(0, "第二张：新标题"), (1, "要点一\r要点二\x0b同一段里换行"), (1, "Latin-1 café")]),
    ])
    b2_offset = len(stream)
    stream += slide_container(["B 页的自由文本框"])
    dir2_offset = len(stream)
    stream += persist_directory([(doc_id, [doc2_offset]), (slide_b, [b2_offset])])
    edit2_offset = len(stream)
    stream += user_edit(edit1_offset, dir2_offset, doc_id)
    return stream, edit2_offset


def current_user_stream(edit_offset: int) -> bytes:
    payload = struct.pack("<IIIHHHH", 20, 0xE391C05F, edit_offset, 0, 0x03F4, 0, 0)
    return record(0, 0, 0x0FF6, payload)


def pad(data: bytes, size: int) -> bytes:
    return data + b"\0" * (size - len(data))


def build_cfb(streams: dict[str, bytes]) -> bytes:
    """最小的 OLE 复合文档（v3，512 字节扇区）。每条流都补到 4096 字节以上，避免写 mini stream。"""
    sector = 512
    ends = 0xFFFFFFFE
    prepared = {name: pad(data, max(4096, -(-len(data) // sector) * sector)) for name, data in streams.items()}
    fat: list[int] = [0xFFFFFFFD, ends]  # 扇区 0 是 FAT 自己，扇区 1 是目录
    starts: dict[str, int] = {}
    body = b""
    for name, data in prepared.items():
        count = len(data) // sector
        first = len(fat)
        starts[name] = first
        fat.extend(first + i + 1 for i in range(count - 1))
        fat.append(ends)
        body += data
    assert len(fat) <= 128, "样本太大，需要多个 FAT 扇区"
    fat_sector = b"".join(struct.pack("<I", v) for v in fat) + b"\xff" * (sector - 4 * len(fat))

    def entry(name: str, kind: int, start: int, size: int, left: int = 0xFFFFFFFF, right: int = 0xFFFFFFFF, child: int = 0xFFFFFFFF) -> bytes:
        raw = name.encode("utf-16le") + b"\0\0"
        return (
            pad(raw, 64) + struct.pack("<HBB", len(raw), kind, 1)
            + struct.pack("<III", left, right, child) + b"\0" * 16 + struct.pack("<I", 0) + b"\0" * 16
            + struct.pack("<IIi", start, size, 0)
        )

    names = list(prepared)
    directory = entry("Root Entry", 5, ends, 0, child=1)
    for index, name in enumerate(names):
        right = index + 2 if index + 1 < len(names) else 0xFFFFFFFF
        directory += entry(name, 2, starts[name], len(prepared[name]), right=right)
    directory = pad(directory, sector)

    header = (
        b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 16
        + struct.pack("<HHHHH", 0x3E, 3, 0xFFFE, 9, 6) + b"\0" * 6
        + struct.pack("<IIIIIIIII", 0, 1, 1, 0, 4096, ends, 0, ends, 0)
        + struct.pack("<I", 0) + b"\xff" * (4 * 108)
    )
    return pad(header, sector) + fat_sector + directory + body


def make_ppt(path: Path) -> None:
    stream, edit_offset = build_ppt_stream()
    path.write_bytes(build_cfb({
        "PowerPoint Document": stream,
        "Current User": current_user_stream(edit_offset),
    }))


if __name__ == "__main__":
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    make_xlsx(OUT_DIR / "office-sample.xlsx")
    make_xls(OUT_DIR / "office-sample.xls")
    make_pptx(OUT_DIR / "office-sample.pptx")
    make_ppt(OUT_DIR / "office-sample.ppt")
    for name in ("xlsx", "xls", "pptx", "ppt"):
        file = OUT_DIR / f"office-sample.{name}"
        print(f"{file.name}: {file.stat().st_size} bytes")
