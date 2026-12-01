import { buildZip } from "./zip.js";
import { splitBoldSegments } from "./inlineMarkdown.js";
import { stripMarkdownFence } from "./markdownToHtml.js";

/**
 * Editable Word (.docx) copy of a résumé, built from the same Markdown the PDF is
 * rendered from. No dependencies: a .docx is a ZIP of a few XML parts, and the
 * server already has a ZIP writer.
 *
 * It uses real Word styles (Title, Heading 1, Heading 2, List Bullet) rather than
 * hand-formatted paragraphs, so editing in Word behaves normally: a new bullet
 * continues the list, a new section heading looks like the others, and ATS parsers
 * see proper headings.
 *
 * Markdown shapes handled (the résumé renderer only emits these):
 *   # Name / headline line / contact line(s)        → header block
 *   ## Section                                       → Heading 1
 *   ### Company | Title (Mon YYYY – Mon YYYY)        → Heading 2, dates right-aligned
 *   plain line right after a ### line                → location (small, muted)
 *   - bullet                                         → List Bullet
 *   **Label:** value                                 → bold label + text
 *   :::grid-* / :::lang-bars fences                  → their lines as plain paragraphs
 */

type Look = {
  accent: string; // section headings, headline
  rule: string; // section heading underline
  ink: string;
  muted: string;
  band?: string; // header shading (rohit theme)
  bandRule?: string; // thick rule under the header band
};

function lookFor(theme: string): Look {
  if (theme === "rohit") {
    return { accent: "1A1A1A", rule: "D4D4D4", ink: "1A1A1A", muted: "4A4A4A", band: "ECECEC", bandRule: "BDA37E" };
  }
  // "standard" and every other theme: the standard theme's teal accent.
  return { accent: "0F766E", rule: "0F766E", ink: "16202E", muted: "4A5563" };
}

const FONT = "Calibri";
// Sizes are half-points (Word's unit): 20 = 10pt.
const SZ = { body: 20, name: 44, headline: 23, contact: 18, h1: 21, h2: 21, loc: 18 };

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function run(text: string, opts: { bold?: boolean; italic?: boolean; color?: string; size?: number } = {}): string {
  const rpr = [
    opts.bold ? "<w:b/>" : "",
    opts.italic ? "<w:i/>" : "",
    opts.color ? `<w:color w:val="${opts.color}"/>` : "",
    opts.size ? `<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>` : "",
  ].join("");
  return `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ""}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}

/** `**bold**` aware runs for one line of text. */
function inlineRuns(line: string, base: { color?: string; size?: number; italic?: boolean } = {}): string {
  return splitBoldSegments(line)
    .map((s) => run(s.text, { ...base, bold: s.bold }))
    .join("");
}

function para(style: string | null, runsXml: string, extraPPr = ""): string {
  const ppr = `${style ? `<w:pStyle w:val="${style}"/>` : ""}${extraPPr}`;
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ""}${runsXml}</w:p>`;
}

/** Right tab stop at the text-area edge (Letter, 0.6in margins → 7.3in = 10512 twips). */
const RIGHT_TAB = 10512;

/** "Company | Title (Jan 2020 – Present)" → ["Company | Title", "Jan 2020 – Present"]. */
function splitRoleDates(text: string): [string, string] {
  const m = text.match(/^(.*?)\s*\(([^()]*\d{4}[^()]*)\)\s*$/);
  return m ? [m[1]!.trim(), m[2]!.trim()] : [text, ""];
}

function documentXml(markdown: string, look: Look): string {
  const lines = stripMarkdownFence(markdown).split(/\r?\n/);
  const body: string[] = [];
  let header: "none" | "after_name" | "after_headline" = "none";
  let afterRole = false;
  const bandPPr = look.band ? `<w:shd w:val="clear" w:color="auto" w:fill="${look.band}"/>` : "";

  for (const raw of lines) {
    const line = raw.trimEnd();
    const t = line.trim();
    if (!t || t === ":::" || /^:::(grid-3|grid-2|lang-bars)$/.test(t)) {
      continue;
    }
    if (line.startsWith("# ")) {
      body.push(para("Title", run(line.slice(2).trim()), bandPPr));
      header = "after_name";
      afterRole = false;
      continue;
    }
    if (line.startsWith("## ")) {
      header = "none";
      afterRole = false;
      body.push(para("Heading1", run(line.slice(3).trim().toUpperCase())));
      continue;
    }
    if (line.startsWith("### ")) {
      header = "none";
      const [left, dates] = splitRoleDates(line.slice(4).trim());
      const runs = inlineRuns(left) + (dates ? `<w:r><w:tab/></w:r>${run(dates, { bold: false, color: look.muted, size: SZ.loc })}` : "");
      body.push(para("Heading2", runs, `<w:tabs><w:tab w:val="right" w:pos="${RIGHT_TAB}"/></w:tabs>`));
      afterRole = true;
      continue;
    }
    const isBullet = line.startsWith("- ") || line.startsWith("* ");
    if (header !== "none" && !isBullet) {
      const isContact = header === "after_headline" || line.includes("|");
      if (isContact) {
        // The last header line carries the band's thick bottom rule (rohit theme).
        const rule = look.bandRule
          ? `<w:pBdr><w:bottom w:val="single" w:sz="36" w:space="6" w:color="${look.bandRule}"/></w:pBdr>`
          : "";
        body.push(para("Contact", inlineRuns(t), rule + bandPPr));
        header = "after_headline"; // a second contact line (e.g. LinkedIn) stays in the header
      } else {
        body.push(para("Headline", inlineRuns(t), bandPPr));
        header = "after_headline";
      }
      continue;
    }
    header = "none";
    if (isBullet) {
      body.push(para("ListBullet", inlineRuns(line.slice(2).trim())));
      afterRole = false;
      continue;
    }
    if (afterRole) {
      body.push(para("Location", inlineRuns(t)));
      afterRole = false;
      continue;
    }
    body.push(para(null, inlineRuns(t)));
  }

  // Remove the duplicated rule: only the LAST header paragraph keeps the band rule.
  const xml = body.join("");
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<w:body>${dedupeHeaderRule(xml)}` +
    `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>` +
    `<w:pgMar w:top="720" w:right="864" w:bottom="720" w:left="864" w:header="432" w:footer="432" w:gutter="0"/>` +
    `</w:sectPr></w:body></w:document>`
  );
}

/** When the header has two contact lines, keep the thick band rule on the last one only. */
function dedupeHeaderRule(xml: string): string {
  const marker = /<w:pBdr><w:bottom w:val="single" w:sz="36"[^>]*\/><\/w:pBdr>/g;
  const hits = [...xml.matchAll(marker)];
  if (hits.length <= 1) return xml;
  let i = 0;
  return xml.replace(marker, (m) => (++i < hits.length ? "" : m));
}

function stylesXml(look: Look): string {
  const rpr = (o: { b?: boolean; sz: number; color?: string; caps?: boolean; i?: boolean; spacing?: number }) =>
    `<w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="${FONT}"/>` +
    (o.b ? "<w:b/>" : "") +
    (o.i ? "<w:i/>" : "") +
    (o.caps ? "<w:caps/>" : "") +
    (o.spacing ? `<w:spacing w:val="${o.spacing}"/>` : "") +
    (o.color ? `<w:color w:val="${o.color}"/>` : "") +
    `<w:sz w:val="${o.sz}"/><w:szCs w:val="${o.sz}"/></w:rPr>`;
  const style = (id: string, name: string, ppr: string, r: string, extra = "") =>
    `<w:style w:type="paragraph" w:customStyle="${/^(Title|Heading1|Heading2|ListBullet)$/.test(id) ? 0 : 1}" w:styleId="${id}">` +
    `<w:name w:val="${name}"/><w:basedOn w:val="Normal"/>${extra}<w:qFormat/><w:pPr>${ppr}</w:pPr>${r}</w:style>`;
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:docDefaults><w:rPrDefault>${rpr({ sz: SZ.body, color: look.ink })}</w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:after="30" w:line="252" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
    style("Title", "Title", `<w:jc w:val="center"/><w:spacing w:before="0" w:after="20"/>`, rpr({ b: true, sz: SZ.name, color: look.ink })) +
    style("Headline", "Resume Headline", `<w:jc w:val="center"/><w:spacing w:after="20"/>`, rpr({ sz: SZ.headline, color: look.accent })) +
    style("Contact", "Resume Contact", `<w:jc w:val="center"/><w:spacing w:after="80"/>`, rpr({ sz: SZ.contact, color: look.muted })) +
    style(
      "Heading1",
      "heading 1",
      `<w:keepNext/><w:spacing w:before="160" w:after="60"/>` +
        `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="${look.rule}"/></w:pBdr><w:outlineLvl w:val="0"/>`,
      rpr({ b: true, sz: SZ.h1, color: look.accent, spacing: 10 }),
      `<w:next w:val="Normal"/>`
    ) +
    style(
      "Heading2",
      "heading 2",
      `<w:keepNext/><w:spacing w:before="100" w:after="0"/><w:outlineLvl w:val="1"/>`,
      rpr({ b: true, sz: SZ.h2, color: look.ink }),
      `<w:next w:val="Location"/>`
    ) +
    style("Location", "Resume Location", `<w:keepNext/><w:spacing w:after="30"/>`, rpr({ i: true, sz: SZ.loc, color: look.muted }), `<w:next w:val="ListBullet"/>`) +
    style(
      "ListBullet",
      "List Bullet",
      `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:spacing w:after="20"/><w:ind w:left="270" w:hanging="200"/>`,
      rpr({ sz: SZ.body, color: look.ink })
    ) +
    `</w:styles>`
  );
}

const NUMBERING_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
  `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/>` +
  `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/>` +
  `<w:pPr><w:ind w:left="270" w:hanging="200"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}"/></w:rPr></w:lvl>` +
  `</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;

const CONTENT_TYPES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
  `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
  `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` +
  `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
  `</Types>`;

const ROOT_RELS =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
  `</Relationships>`;

const DOC_RELS =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>` +
  `</Relationships>`;

function coreXml(title: string, author: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ` +
    `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:title>${esc(title)}</dc:title><dc:creator>${esc(author)}</dc:creator><cp:lastModifiedBy>${esc(author)}</cp:lastModifiedBy>` +
    `</cp:coreProperties>`
  );
}

/** Build the .docx bytes for a résumé's Markdown. */
export function resumeMarkdownToDocx(markdown: string, theme: string, author: string): Buffer {
  const look = lookFor(theme);
  const f = (name: string, s: string) => ({ name, data: Buffer.from(s, "utf8") });
  return buildZip([
    f("[Content_Types].xml", CONTENT_TYPES),
    f("_rels/.rels", ROOT_RELS),
    f("word/document.xml", documentXml(markdown, look)),
    f("word/styles.xml", stylesXml(look)),
    f("word/numbering.xml", NUMBERING_XML),
    f("word/_rels/document.xml.rels", DOC_RELS),
    f("docProps/core.xml", coreXml(`${author} — Resume`, author)),
  ]);
}

/** The Word file's name next to a résumé PDF: rohit_kumar.pdf → rohit_kumar.docx. */
export function docxNameForPdf(pdfName: string): string {
  return pdfName.replace(/\.pdf$/i, "") + ".docx";
}
