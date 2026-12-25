#!/usr/bin/env python3
"""Render a report Markdown file to DOCX.

This is intentionally small and dependency-light: it targets the Markdown that
the CTF report agents actually produce (headings, paragraphs, lists, fenced
code, tables, blockquotes and local images), and never executes embedded HTML.
If a .docx template is supplied its page setup, headers/footers and styles are
reused while the body is rebuilt from the merged report.
"""
from __future__ import annotations

import os
import re
import sys
import urllib.parse
from pathlib import Path

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt


INLINE_RE = re.compile(
    r"(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|!\[[^\]]*\]\([^)\n]+\)|"
    r"\[[^\]]+\]\([^)\n]+\)|\*[^*\n]+\*)"
)
IMAGE_RE = re.compile(r"^!\[([^\]]*)\]\(([^)\n]+)\)$")
ORDERED_RE = re.compile(r"^(\s*)\d+[.)]\s+(.*)$")
BULLET_RE = re.compile(r"^(\s*)[-*+]\s+(.*)$")


def set_run_font(run, name: str | None = None, size: float | None = None) -> None:
    if name:
        run.font.name = name
        rpr = run._element.get_or_add_rPr()
        rfonts = rpr.find(qn("w:rFonts"))
        if rfonts is None:
            rfonts = OxmlElement("w:rFonts")
            rpr.append(rfonts)
        rfonts.set(qn("w:eastAsia"), name)
    if size:
        run.font.size = Pt(size)


def shade(cell_or_paragraph, fill: str) -> None:
    if hasattr(cell_or_paragraph, "_tc"):
        props = cell_or_paragraph._tc.get_or_add_tcPr()
    else:
        props = cell_or_paragraph._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    props.append(shd)


def add_bottom_border(paragraph) -> None:
    props = paragraph._p.get_or_add_pPr()
    border = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), "6")
    bottom.set(qn("w:space"), "4")
    bottom.set(qn("w:color"), "B7C0CC")
    border.append(bottom)
    props.append(border)


def image_path(raw_url: str, base_dir: Path) -> Path | None:
    url = raw_url.strip()
    if url.startswith("<") and url.endswith(">"):
        url = url[1:-1]
    match = re.match(r"^(.*?)(?:\s+[\"'][^\"']*[\"'])?$", url)
    if match:
        url = match.group(1).strip()
    if re.match(r"^[a-zA-Z]+://", url) or url.startswith("data:"):
        return None
    url = urllib.parse.unquote(url)
    candidate = Path(url)
    if not candidate.is_absolute():
        candidate = base_dir / candidate
    try:
        candidate = candidate.resolve()
    except OSError:
        return None
    return candidate if candidate.is_file() else None


def add_inline(paragraph, raw: str, base_dir: Path, *, bold: bool = False, italic: bool = False) -> None:
    position = 0
    for match in INLINE_RE.finditer(raw):
        if match.start() > position:
            run = paragraph.add_run(raw[position:match.start()])
            run.bold = bold or None
            run.italic = italic or None
            set_run_font(run)
        token = match.group(0)
        if token.startswith("**") or token.startswith("__"):
            run = paragraph.add_run(token[2:-2])
            run.bold = True
            if italic:
                run.italic = True
            set_run_font(run)
        elif token.startswith("`"):
            run = paragraph.add_run(token[1:-1])
            set_run_font(run, "Consolas", 9)
            run.bold = bold or None
        elif token.startswith("!["):
            image_match = re.match(r"!\[([^\]]*)\]\(([^)\n]+)\)", token)
            if image_match:
                path = image_path(image_match.group(2), base_dir)
                if path is not None:
                    try:
                        paragraph.add_run().add_picture(str(path), width=Inches(5.9))
                    except Exception:
                        paragraph.add_run(f"[图片：{image_match.group(1) or path.name}]")
                else:
                    paragraph.add_run(f"[图片：{image_match.group(1) or image_match.group(2)}]")
        elif token.startswith("["):
            link_match = re.match(r"\[([^\]]+)\]\(([^)\n]+)\)", token)
            if link_match:
                label, url = link_match.group(1), link_match.group(2).strip()
                run = paragraph.add_run(label)
                run.font.color.rgb = None
                if url and url != label:
                    suffix = paragraph.add_run(f" ({url})")
                    set_run_font(suffix)
                else:
                    set_run_font(run)
        elif token.startswith("*") and token.endswith("*") and len(token) >= 2:
            run = paragraph.add_run(token[1:-1])
            run.italic = True
            run.bold = bold or None
            set_run_font(run)
        position = match.end()
    if position < len(raw):
        run = paragraph.add_run(raw[position:])
        run.bold = bold or None
        run.italic = italic or None
        set_run_font(run)


def split_table_row(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def looks_like_table(lines: list[str], i: int) -> bool:
    if i + 1 >= len(lines):
        return False
    return "|" in lines[i] and "|" in lines[i + 1] and re.match(r"^\s*\|?\s*:?-{3,}", lines[i + 1]) is not None


def add_image_paragraph(doc, alt: str, url: str, base_dir: Path) -> None:
    paragraph = doc.add_paragraph()
    paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
    path = image_path(url, base_dir)
    if path is not None:
        try:
            paragraph.add_run().add_picture(str(path), width=Inches(5.9))
            return
        except Exception:
            pass
    paragraph.add_run(f"[图片：{alt or url}]")


def add_code_block(doc, lines: list[str], language: str) -> None:
    paragraph = doc.add_paragraph()
    paragraph.paragraph_format.space_before = Pt(3)
    paragraph.paragraph_format.space_after = Pt(7)
    paragraph.paragraph_format.line_spacing = 1.0
    shade(paragraph, "F3F5F8")
    for index, line in enumerate(lines):
        run = paragraph.add_run(line)
        set_run_font(run, "Consolas", 8.5)
        if index != len(lines) - 1:
            run.add_break()


def add_table(doc, rows: list[list[str]], base_dir: Path) -> None:
    width = max(1, max(len(row) for row in rows))
    table = doc.add_table(rows=len(rows), cols=width)
    try:
        table.style = "Table Grid"
    except Exception:
        pass
    for row_index, row in enumerate(rows):
        for col_index in range(width):
            cell = table.cell(row_index, col_index)
            text = row[col_index] if col_index < len(row) else ""
            paragraph = cell.paragraphs[0]
            add_inline(paragraph, text, base_dir, bold=row_index == 0)
            if row_index == 0:
                shade(cell, "EDF1F5")
    doc.add_paragraph()


def clear_template_body(doc) -> None:
    body = doc.element.body
    for child in list(body):
        if child.tag.endswith("}sectPr"):
            continue
        body.remove(child)


def configure_document(doc, template_used: bool) -> None:
    for section in doc.sections:
        if not template_used:
            section.top_margin = Inches(0.82)
            section.bottom_margin = Inches(0.82)
            section.left_margin = Inches(0.78)
            section.right_margin = Inches(0.78)
    try:
        normal = doc.styles["Normal"]
        normal.font.name = "PingFang SC"
        normal.font.size = Pt(10.5)
        normal.element.rPr.rFonts.set(qn("w:eastAsia"), "PingFang SC")
        normal.paragraph_format.line_spacing = 1.45
        normal.paragraph_format.space_after = Pt(5)
    except Exception:
        pass


def add_page_number_footer(doc) -> None:
    for section in doc.sections:
        footer = section.footer
        paragraph = footer.paragraphs[0] if footer.paragraphs else footer.add_paragraph()
        paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
        run = paragraph.add_run()
        field = OxmlElement("w:fldSimple")
        field.set(qn("w:instr"), "PAGE")
        run._r.addnext(field)


def render(md_path: Path, output_path: Path, template: Path | None, title: str) -> None:
    markdown = md_path.read_text(encoding="utf-8").replace("\r\n", "\n")
    base_dir = md_path.parent

    template_used = False
    doc = None
    if template is not None and template.suffix.lower() == ".docx" and template.is_file():
        try:
            doc = Document(str(template))
            clear_template_body(doc)
            template_used = True
        except Exception as exc:
            print(f"template could not be used: {exc}", file=sys.stderr)
            doc = None
    if doc is None:
        doc = Document()
    configure_document(doc, template_used)
    add_page_number_footer(doc)

    lines = markdown.split("\n")
    i = 0
    paragraph_lines: list[str] = []
    quote_lines: list[str] = []
    saw_block = False

    def flush_paragraph() -> None:
        nonlocal paragraph_lines, saw_block
        if not paragraph_lines:
            return
        paragraph = doc.add_paragraph()
        add_inline(paragraph, "\n".join(paragraph_lines), base_dir)
        paragraph_lines = []
        saw_block = True

    def flush_quote() -> None:
        nonlocal quote_lines, saw_block
        if not quote_lines:
            return
        for line in quote_lines:
            paragraph = doc.add_paragraph(style="Intense Quote" if "Intense Quote" in [s.name for s in doc.styles] else None)
            paragraph.paragraph_format.left_indent = Inches(0.25)
            add_inline(paragraph, line, base_dir, italic=True)
        quote_lines = []
        saw_block = True

    while i < len(lines):
        line = lines[i]
        fence = re.match(r"^```\s*([^\s`]*)?", line)
        if fence:
            flush_paragraph()
            flush_quote()
            language = fence.group(1) or ""
            code_lines = []
            i += 1
            while i < len(lines) and not lines[i].startswith("```"):
                code_lines.append(lines[i])
                i += 1
            i += 1
            add_code_block(doc, code_lines, language)
            saw_block = True
            continue
        if not line.strip():
            flush_paragraph()
            flush_quote()
            i += 1
            continue
        if line.lstrip().startswith("<!--"):
            flush_paragraph()
            i += 1
            continue
        heading = re.match(r"^(#{1,6})\s+(.*)$", line)
        if heading:
            flush_paragraph()
            flush_quote()
            level = len(heading.group(1))
            text = re.sub(r"\s+#+\s*$", "", heading.group(2))
            paragraph = doc.add_paragraph(style=f"Heading {min(level, 6)}")
            add_inline(paragraph, text, base_dir)
            if level == 1 and saw_block:
                paragraph.paragraph_format.page_break_before = True
            for run in paragraph.runs:
                if run.font.size is None:
                    run.font.size = Pt(max(13, 23 - level * 2))
                set_run_font(run, "PingFang SC")
            saw_block = True
            i += 1
            continue
        if re.match(r"^\s*(?:---+|\*\*\*+|___+)\s*$", line):
            flush_paragraph()
            flush_quote()
            rule = doc.add_paragraph()
            add_bottom_border(rule)
            i += 1
            continue
        if looks_like_table(lines, i):
            flush_paragraph()
            flush_quote()
            rows = [split_table_row(lines[i])]
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip():
                rows.append(split_table_row(lines[i]))
                i += 1
            add_table(doc, rows, base_dir)
            saw_block = True
            continue
        if line.lstrip().startswith(">"):
            flush_paragraph()
            quote_lines.append(line.lstrip()[1:].lstrip())
            i += 1
            continue
        bullet = BULLET_RE.match(line)
        ordered = ORDERED_RE.match(line)
        if bullet or ordered:
            flush_paragraph()
            flush_quote()
            match = bullet or ordered
            indent = len(match.group(1).replace("\t", "    "))
            style = "List Bullet" if bullet else "List Number"
            if indent >= 2:
                style += " 2"
            try:
                paragraph = doc.add_paragraph(style=style)
            except Exception:
                paragraph = doc.add_paragraph()
                paragraph.paragraph_format.left_indent = Inches(0.25 + min(indent, 8) * 0.06)
            add_inline(paragraph, match.group(2), base_dir)
            saw_block = True
            i += 1
            continue
        image_only = IMAGE_RE.match(line.strip())
        if image_only:
            flush_paragraph()
            flush_quote()
            add_image_paragraph(doc, image_only.group(1), image_only.group(2), base_dir)
            saw_block = True
            i += 1
            continue
        paragraph_lines.append(line)
        i += 1

    flush_paragraph()
    flush_quote()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(output_path))
    print(f"wrote {output_path} ({output_path.stat().st_size} bytes)")


def main() -> int:
    if len(sys.argv) < 5:
        print("usage: export_docx.py MARKDOWN OUTPUT TEMPLATE TITLE", file=sys.stderr)
        return 2
    md_path = Path(sys.argv[1]).resolve()
    output_path = Path(sys.argv[2]).resolve()
    template = Path(sys.argv[3]).resolve() if sys.argv[3] else None
    title = sys.argv[4]
    render(md_path, output_path, template, title)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
