import { describe, expect, it } from "vitest";
import { parseDocx } from "../docx";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a valid uncompressed (STORE) ZIP buffer for testing parseDocx in memory. */
function makeStoredZip(files: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content, "utf8");
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...locals, centralDir, eocd]));
}

describe("parseDocx track changes", () => {
  it("skips <w:moveFrom> and <w:del> while keeping <w:moveTo> and <w:ins> so moved paragraphs are not duplicated", async () => {
    const docx = makeStoredZip({
      "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
      "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p>
              <w:r><w:t>Intro </w:t></w:r>
              <w:del><w:r><w:t>deleted text </w:t></w:r></w:del>
              <w:ins><w:r><w:t>inserted text.</w:t></w:r></w:ins>
            </w:p>
            <w:moveFrom w:id="1" w:author="Author">
              <w:p><w:r><w:t>Moved citation paragraph [1].</w:t></w:r></w:p>
            </w:moveFrom>
            <w:p>
              <w:r><w:t>Middle paragraph. </w:t></w:r>
              <w:moveFrom w:id="2" w:author="Author"><w:r><w:t>Inline moved-from phrase.</w:t></w:r></w:moveFrom>
            </w:p>
            <w:moveTo w:id="3" w:author="Author">
              <w:p><w:r><w:t>Moved citation paragraph [1].</w:t></w:r></w:p>
            </w:moveTo>
          </w:body>
        </w:document>`,
    });

    const { text } = await parseDocx(docx);
    expect(text).toContain("Intro inserted text.");
    expect(text).not.toContain("deleted text");
    expect(text).not.toContain("Inline moved-from phrase.");
    expect(text).toContain("Middle paragraph.");
    const matches = text.match(/Moved citation paragraph \[1\]\./g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it("P2 #3: ignores <w:del> / <w:moveFrom> outside <w:body> so deleted counter never underflows", async () => {
    const docx = makeStoredZip({
      "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
      "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:del><w:r><w:t>outside-body-del</w:t></w:r></w:del>
          <w:moveFrom w:id="9" w:author="Author"><w:r><w:t>outside-body-move</w:t></w:r></w:moveFrom>
          <w:body>
            <w:p><w:r><w:t>Visible body paragraph after external del tags.</w:t></w:r></w:p>
          </w:body>
        </w:document>`,
    });

    const { text } = await parseDocx(docx);
    expect(text).toContain("Visible body paragraph after external del tags.");
    expect(text).not.toContain("outside-body-del");
    expect(text).not.toContain("outside-body-move");
  });
});
