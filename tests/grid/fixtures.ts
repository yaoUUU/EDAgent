import { pdf } from "../pdf/fixtures.js";

// Draw a stepped two-level header, four ordinary data rows and an inline RGB image.
// PDF content streams use the bottom left as origin. Work in physical coordinates here.
export function formPdf() {
  const x = [45.125, 104, 172.25, 248, 340, 425.75, 540.5];
  const y = [75.5, 106.25, 142, 185, 227, 263, 300.75];
  const ops = ["0.25 w 0 0 1 RG"];
  function line(i: number, j: number, p: number, q: number) {
    ops.push(x[i] + " " + (792 - y[j]) + " m " + x[p] + " " + (792 - y[q]) + " l S");
  }
  for (let i = 0; i < x.length; i++) line(i, i === 1 ? 2 : i === 3 ? 1 : 0, i, 6);
  for (let j = 0; j < y.length; j++) line(j === 1 ? 2 : 0, j, j === 1 ? 4 : 6, j);

  function label(column: number, row: number, value: string, dx = 6, dy = 16, size = 10) {
    const ascii = /^[\x00-\xff]*$/.test(value);
    const bytes = ascii ? Buffer.from(value, "latin1") : Buffer.from(value, "utf16le").swap16();
    ops.push("BT /" + (ascii ? "F" : "C") + " " + size + " Tf " + (x[column] + dx) + " " +
      (792 - y[row] - dy) + " Td <" + bytes.toString("hex") + "> Tj ET");
  }
  ops.push("1 0 0 rg");
  label(0, 0, "检查项目");
  ops.push("0 g");
  label(2, 0, "实测值");
  label(4, 0, "结论");
  label(5, 0, "签名");
  label(2, 1, "正偏差");
  label(3, 1, "负偏差");
  label(0, 2, "标高");
  label(0, 2, "(mm)", 6, 31);
  label(1, 2, "A-01");
  label(2, 2, "±2.5 mm");
  label(3, 2, "-1.0 mm");
  label(4, 2, "合格");
  label(0, 3, "面积");
  label(1, 3, "m");
  label(1, 3, "2", 15, 12, 6);
  label(2, 3, "H");
  label(2, 3, "2", 14, 20, 6);
  label(2, 3, "O", 18);
  label(0, 4, "长度");
  label(1, 4, "A-03");
  label(0, 5, "标记");
  ops.push("q 12 0 0 8 450 500 cm BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID ff0000> EI Q");
  return pdf({ text: "Outside only", commands: ops.join("\n") });
}
