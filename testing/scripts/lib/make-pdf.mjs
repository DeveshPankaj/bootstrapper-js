// Small PDFs for tests, written by hand (no dependency): pages of Helvetica text, an outline,
// link annotations, and optionally the standard security handler (RC4 40-bit, revision 2) so a
// file asks for a password.
//
//   makePdf({ pages: [['Title', 'a line', …], …], outline: [['Introduction', 1], …],
//             links: [{ page: 1, rect: [x1, y1, x2, y2], uri: 'https://…' }], password: 'pw' })
//   → Buffer
//
// Positions are PDF points from the bottom left of a US Letter page (612 × 792).
import { createHash } from 'node:crypto';

const PAD = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
const md5 = (...parts) => createHash('md5').update(Buffer.concat(parts)).digest();
function rc4(key, data) {
    const s = Array.from({ length: 256 }, (_, i) => i);
    for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; [s[i], s[j]] = [s[j], s[i]]; }
    const out = Buffer.alloc(data.length);
    for (let n = 0, i = 0, j = 0; n < data.length; n++) {
        i = (i + 1) & 255; j = (j + s[i]) & 255; [s[i], s[j]] = [s[j], s[i]];
        out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
    }
    return out;
}
const padded = (pw) => Buffer.concat([Buffer.from(pw, 'latin1'), PAD]).subarray(0, 32);
const pdfString = (s) => `(${String(s).replace(/[\\()]/g, (c) => `\\${c}`)})`;

export function makePdf({ pages, outline = [], links = [], password = null }) {
    const objects = [];        // index n-1 → { dict, stream? }
    const add = (o) => { objects.push(o); return objects.length; };
    const catalog = add(null);
    const pagesObj = add(null);
    const font = add({ dict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' });
    const pageIds = pages.map(() => add(null));
    pages.forEach((lines, i) => {
        const ops = ['BT', '/F1 26 Tf', '72 700 Td', `${pdfString(lines[0] || '')} Tj`, '/F1 14 Tf', '0 -36 Td'];
        for (const line of lines.slice(1)) ops.push(`${pdfString(line)} Tj`, '0 -22 Td');
        ops.push('ET');
        const content = add({ dict: '', stream: Buffer.from(ops.join('\n'), 'latin1') });
        const annots = links.filter((l) => l.page === i + 1).map((l) => add({
            dict: `<< /Type /Annot /Subtype /Link /Rect [${l.rect.join(' ')}] /Border [0 0 0] /A << /S /URI /URI ${pdfString(l.uri)} >> >>`,
            strings: true,
        }));
        objects[pageIds[i] - 1] = {
            dict: `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R${annots.length ? ` /Annots [${annots.map((a) => `${a} 0 R`).join(' ')}]` : ''} >>`,
        };
    });
    let outlinesRef = '';
    if (outline.length) {
        const root = add(null);
        const ids = outline.map(() => add(null));
        outline.forEach(([title, page], i) => {
            objects[ids[i] - 1] = {
                dict: `<< /Title ${pdfString(title)} /Parent ${root} 0 R${i > 0 ? ` /Prev ${ids[i - 1]} 0 R` : ''}${i < ids.length - 1 ? ` /Next ${ids[i + 1]} 0 R` : ''} /Dest [${pageIds[page - 1]} 0 R /XYZ 0 792 0] >>`,
                strings: true,
            };
        });
        objects[root - 1] = { dict: `<< /Type /Outlines /First ${ids[0]} 0 R /Last ${ids[ids.length - 1]} 0 R /Count ${ids.length} >>` };
        outlinesRef = ` /Outlines ${root} 0 R /PageMode /UseOutlines`;
    }
    objects[catalog - 1] = { dict: `<< /Type /Catalog /Pages ${pagesObj} 0 R${outlinesRef} >>` };
    objects[pagesObj - 1] = { dict: `<< /Type /Pages /Kids [${pageIds.map((p) => `${p} 0 R`).join(' ')}] /Count ${pageIds.length} >>` };

    // The standard security handler, revision 2: owner and user passwords, a 40-bit RC4 key.
    const id = md5(Buffer.from(`test-pdf ${pages.length} ${JSON.stringify(pages).length}`));
    let encrypt = null;
    let fileKey = null;
    if (password != null) {
        const P = -44; // print and copy allowed
        const O = rc4(md5(padded(`${password}-owner`)).subarray(0, 5), padded(password));
        const pBytes = Buffer.alloc(4); pBytes.writeInt32LE(P);
        fileKey = md5(padded(password), O, pBytes, id).subarray(0, 5);
        const U = rc4(fileKey, PAD);
        encrypt = add({ dict: `<< /Filter /Standard /V 1 /R 2 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P ${P} >>`, plain: true });
    }
    const objKey = (n) => md5(fileKey, Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255, 0, 0])).subarray(0, 10);
    const encryptStrings = (n, dict) => dict.replace(/\((?:\\.|[^\\)])*\)/g, (lit) => {
        const raw = Buffer.from(lit.slice(1, -1).replace(/\\(.)/g, '$1'), 'latin1');
        return `<${rc4(objKey(n), raw).toString('hex')}>`;
    });

    const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    let offset = chunks[0].length;
    const offsets = [];
    objects.forEach((o, i) => {
        const n = i + 1;
        offsets.push(offset);
        let body;
        if (o.stream) {
            const data = fileKey && !o.plain ? rc4(objKey(n), o.stream) : o.stream;
            body = Buffer.concat([Buffer.from(`${n} 0 obj\n<< /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
        } else {
            const dict = fileKey && o.strings && !o.plain ? encryptStrings(n, o.dict) : o.dict;
            body = Buffer.from(`${n} 0 obj\n${dict}\nendobj\n`, 'latin1');
        }
        chunks.push(body);
        offset += body.length;
    });
    const xref = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n', ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
    const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${encrypt ? ` /Encrypt ${encrypt} 0 R` : ''} /ID [<${id.toString('hex')}> <${id.toString('hex')}>] >>\nstartxref\n${offset}\n%%EOF\n`;
    chunks.push(Buffer.from(xref + trailer, 'latin1'));
    return Buffer.concat(chunks);
}
