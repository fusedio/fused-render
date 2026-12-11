"""The bots' image and document readers where macOS's `sips` / `textutil` do
not exist (Linux, Windows): Pillow for images, zip+XML for .docx / .odt, a
small reader for RTF. macOS keeps its built-in tools; these paths are forced
here by hiding them, so the test is the same on every OS."""
import io
import zipfile

import pytest

from fused_render.bots import _imaging
from fused_render.bots import browser as browser_mod
from fused_render.bots import filereader as fr

Image = pytest.importorskip("PIL.Image")


@pytest.fixture
def no_mac_tools(monkeypatch):
    monkeypatch.setattr(fr.shutil, "which", lambda name: None)
    monkeypatch.setattr(browser_mod, "_use_sips", lambda: False)


def _png(path, size):
    Image.new("RGBA", size, (200, 30, 30, 255)).save(path, "PNG")
    return str(path)


def _size(data_or_path):
    src = io.BytesIO(data_or_path) if isinstance(data_or_path, bytes) else data_or_path
    with Image.open(src) as im:
        return im.format, im.size


def test_fit_scales_down_in_place_and_never_up(tmp_path):
    big = _png(tmp_path / "big.png", (1920, 1070))
    assert _imaging.fit(big, big, 1280) is True
    assert _size(big) == ("PNG", (1280, 713))
    small = _png(tmp_path / "small.png", (300, 200))
    assert _imaging.fit(small, small, 1280) is True
    assert _size(small) == ("PNG", (300, 200))
    assert _imaging.width(big) == 1280
    assert _imaging.width(str(tmp_path / "missing.png")) == 0


def test_to_jpeg_bounds_width_or_longer_side(tmp_path):
    src = _png(tmp_path / "s.png", (1000, 2000))
    out = str(tmp_path / "o.jpg")
    assert _imaging.to_jpeg(src, out, 60, max_width=500) is True
    assert _size(out) == ("JPEG", (500, 1000))       # width alone is bounded
    assert _imaging.to_jpeg(src, out, 60, fit=500) is True
    assert _size(out) == ("JPEG", (250, 500))        # the longer side is bounded
    assert _imaging.to_jpeg(src, out, 60) is True
    assert _size(out) == ("JPEG", (1000, 2000))
    assert _size(src) == ("PNG", (1000, 2000))       # the original is never touched


def test_a_file_that_is_not_an_image_answers_false(tmp_path):
    bad = tmp_path / "x.png"
    bad.write_bytes(b"not an image")
    assert _imaging.to_jpeg(str(bad), str(tmp_path / "o.jpg")) is False
    assert _imaging.fit(str(bad), str(bad), 100) is False
    assert bad.read_bytes() == b"not an image"
    assert not (tmp_path / "o.jpg").exists()


def test_browser_screenshot_helpers_work_without_sips(tmp_path, no_mac_tools):
    shot = _png(tmp_path / "shot.png", (1920, 1070))
    assert browser_mod._fit_width(shot, browser_mod.VIEWPORT[0]) is True
    assert _size(shot) == ("PNG", (1280, 713))
    thumb = str(tmp_path / "t.jpg")
    assert browser_mod._to_jpeg(shot, thumb, 50, fit=512) is True
    assert _size(thumb)[0] == "JPEG" and max(_size(thumb)[1]) == 512
    full = str(tmp_path / "f.jpg")
    assert browser_mod._to_jpeg(shot, full, 60, max_width=1280) is True
    assert _size(full) == ("JPEG", (1280, 713))


def test_readfile_image_without_sips(tmp_path, no_mac_tools):
    p = _png(tmp_path / "wide.png", (3000, 1000))
    text, img = fr.read_file(p)
    assert text.startswith("IMAGE wide.png") and img
    assert _size(img) == ("JPEG", (fr.MAX_IMAGE_WIDTH, round(1000 * fr.MAX_IMAGE_WIDTH / 3000)))


DOCX_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    '<w:p><w:r><w:t>Dear Ana,</w:t></w:r></w:p>'
    '<w:p><w:r><w:t xml:space="preserve">The total is </w:t></w:r><w:r><w:t>42</w:t><w:tab/><w:t>EUR</w:t></w:r></w:p>'
    '</w:body></w:document>')
ODT_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>'
    '<text:h>Title</text:h><text:p>First <text:span>line</text:span></text:p>'
    '</office:text></office:body></office:document-content>')


def _zip(path, member, xml):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(member, xml)
    return str(path)


def test_readfile_docx_and_odt_without_textutil(tmp_path, no_mac_tools):
    text, img = fr.read_file(_zip(tmp_path / "letter.docx", "word/document.xml", DOCX_XML))
    assert img is None and "converted to text" in text
    assert text.endswith("Dear Ana,\nThe total is 42\tEUR")
    text, _ = fr.read_file(_zip(tmp_path / "note.odt", "content.xml", ODT_XML))
    assert text.endswith("Title\nFirst line")


def test_readfile_rtf_without_textutil(tmp_path, no_mac_tools):
    rtf = ("{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Helvetica;}}{\\colortbl;\\red0\\green0\\blue0;}"
           "{\\*\\generator Riched20;}\\f0\\fs24 Hello \\b world\\b0\\par caf\\'e9 \\u8212? end "
           "{\\pict\\pngblip 89504e47}\\line braces \\{ok\\}}")
    p = tmp_path / "a.rtf"
    p.write_bytes(rtf.encode("ascii"))
    text, img = fr.read_file(str(p))
    assert img is None
    assert text.endswith("Hello world\ncafé — end \nbraces {ok}")
    assert "Helvetica" not in text and "89504e47" not in text and "Riched" not in text


def test_formats_with_no_portable_reader_say_so(tmp_path, no_mac_tools):
    doc = tmp_path / "old.doc"
    doc.write_bytes(b"\xd0\xcf\x11\xe0 binary word")
    text, img = fr.read_file(str(doc))
    assert img is None and text.startswith("error: could not extract text from old.doc")
    pdf = tmp_path / "a.pdf"
    pdf.write_bytes(b"%PDF-1.4 nothing")
    import sys
    if sys.platform != "darwin":  # macOS reads PDFs through PDFKit
        text, img = fr.read_file(str(pdf))
        assert img is None and text.startswith("error: cannot read a.pdf") and "file://" in text
