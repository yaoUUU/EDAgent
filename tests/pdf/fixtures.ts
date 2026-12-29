// Minimal PDF writer for deterministic, offline test inputs. Objects use ASCII
// (text is hexadecimal), so string indices are exact byte offsets for xref.
function document(objects: string[], trailer = "") {
  let file = "%PDF-1.6\n";
  const entries = ["0000000000 65535 f "];
  for (const [i, object] of objects.entries()) {
    entries.push(String(file.length).padStart(10, "0") + " 00000 n ");
    file += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const start = file.length;
  file += `xref\n0 ${entries.length}\n${entries.join("\n")}\n`;
  file += `trailer\n<< /Size ${entries.length} /Root 1 0 R ${trailer} >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(file, "ascii");
}

const catalog = "<< /Type /Catalog /Pages 2 0 R >>";
const media = ([x, y] = [0, 0]) => `/Type /Page /Parent 2 0 R /MediaBox [${x} ${y} ${612 + x} ${792 + y}]`;
type PdfPage = string | {
  text?: string;
  commands?: string;
  grids?: number;
  rotate?: 90 | 180 | 270;
  origin?: [number, number];
  broken?: boolean | "flate";
  unit?: number;
};

export function pdf(...pages: PdfPage[]) {
  const refs = pages.map((_, i) => `${5 + 2 * i} 0 R`);
  const objects = [
    catalog,
    `<< /Type /Pages /Kids [${refs.join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H " +
      "/DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light " +
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> " +
      "/FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [0 -200 1000 900] " +
      "/Ascent 900 /Descent -200 /CapHeight 700 /ItalicAngle 0 /StemV 80 >> >>] >>",
  ];
  for (const page of pages) {
    const { text = "", grids = 0, rotate = 0, origin, broken, unit = 1, commands } =
      typeof page === "string" ? { text: page } : page;
    const unicode = /[^\x00-\x7f]/.test(text);
    const lines = text.split("\n").map(line => {
      const bytes = unicode ? Buffer.from(line, "utf16le").swap16() : Buffer.from(line, "ascii");
      return `<${bytes.toString("hex")}> Tj T*`;
    });
    let stream = text ? `BT /${unicode ? "C" : "F"} 10 Tf 12 TL 36 750 Td\n${lines.join("\n")}\nET\n` : "";
    // Each disconnected 2×2 grid has four empty cells, drawn with six strokes.
    for (let k = 0; k < grids; k++) {
      const x = 36 + (k % 5) * 110;
      const y = 660 - Math.floor(k / 5) * 54;
      for (let i = 0; i < 3; i++) {
        stream += `${x + i * 40} ${y} m ${x + i * 40} ${y + 36} l S\n`;
        stream += `${x} ${y + i * 18} m ${x + 80} ${y + i * 18} l S\n`;
      }
    }
    if (commands) stream += commands + "\n";
    const bold = commands?.includes("/B ") ?
      " /B << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>" : "";
    const font = commands ? "/F 3 0 R /C 4 0 R" + bold : unicode ? "/C 4 0 R" : "/F 3 0 R";
    objects.push(`<< ${media(origin)} /UserUnit ${unit} /Rotate ${rotate} /Resources << /Font << ${font} >> >> ` +
      `/Contents ${objects.length + 2} 0 R >>`);
    const filter = broken === "flate" ? "/Filter /FlateDecode" : broken ? "/Filter /UnknownFilter" : "";
    objects.push(`<< /Length ${stream.length} ${filter} >>\nstream\n${stream}\nendstream`);
  }
  return document(objects);
}

export function heavyPdf(count = 500) {
  return pdf(...Array.from({ length: count }, (_, i) => ({
    text: `Page ${i + 1}\n` + "Sample 0123456789 ".repeat(30), grids: 15,
  })));
}

export function blankPdf(count: number) {
  // Limit fan-out so parsing one very large Kids array doesn't dominate the test.
  const entries = [catalog, ""];
  const branches = [];
  for (let start = 0; start < count; start += 100) {
    const node = entries.length + 1;
    branches.push(`${node} 0 R`);
    const refs = Array.from({ length: Math.min(100, count - start) }, (_, i) => `${node + 1 + i} 0 R`);
    entries.push(`<< /Type /Pages /Parent 2 0 R /Kids [${refs.join(" ")}] /Count ${refs.length} >>`,
      ...refs.map(() => `<< /Type /Page /Parent ${node} 0 R >>`));
  }
  entries[1] = `<< /Type /Pages /Kids [${branches.join(" ")}] /Count ${count} /MediaBox [0 0 612 792] /Resources << >> >>`;
  return document(entries);
}

export function encryptedPdf() {
  // Standard AES-128 encryption dictionary and file ID from pypdf 6.21.4:
  // w = PdfWriter(); w.add_blank_page(612,792); w.encrypt("fixture-password", algorithm="AES-128")
  // A blank page needs no encrypted streams. Reading the page tree still requires the password.
  const id = "<3561313262376437383561366435353735363962623730643234323261373039>";
  return document([
    catalog,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< ${media()} /Resources << >> >>`,
    "<< /Filter /Standard /V 4 /R 4 /Length 128 /P -4 " +
      "/O <c94bfe660a46b3f9d75cbc0dd10d8557c667c619cd60761a87b46a9ac084e566> " +
      "/U <58214c2fc4318b04619dcdb81695d81c28bf4e5e4e758a4164004e56fffa0108> " +
      "/CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV2 /Length 16 >> >> /StmF /StdCF /StrF /StdCF >>",
  ], `/ID [${id} ${id}] /Encrypt 4 0 R`);
}

// Four glyphs map to five code points (six UTF-16 code units): 甲😀e\u0301乙.
// The UCS-2 font in pdf() cannot represent supplementary characters.
export function unicodePdf() {
  const cmap = `begincmap
1 begincodespacerange
<00> <FF>
endcodespacerange
4 beginbfchar
<41> <7532>
<42> <D83DDE00>
<43> <00650301>
<44> <4E59>
endbfchar
endcmap`;
  const stream = (body: string) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
  return document([
    catalog,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< ${media()} /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>",
    stream("BT /F 10 Tf 36 750 Td (ABCD) Tj ET"),
    stream(cmap),
  ]);
}
