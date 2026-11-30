// Structured résumé <-> DOCX in the November one-page layout (Arial, navy headings, right-tab dates).
import fs from "node:fs";
import path from "node:path";
import { readZip, writeZip } from "./zip.ts";
import { REPO_ROOT, profile } from "./store.ts";

const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, "&");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function runInfo(runXml) {
  const rpr = (runXml.match(/<w:rPr>([\s\S]*?)<\/w:rPr>/) || [, ""])[1];
  const texts = [...runXml.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>/g)].map(m => m[0] === "<w:tab/>" ? "\t" : decode(m[1]));
  return {
    text: texts.join(""),
    bold: /<w:b\/>/.test(rpr), italic: /<w:i\/>/.test(rpr),
    color: (rpr.match(/<w:color w:val="([0-9A-F]+)"/) || [])[1],
    size: +((rpr.match(/<w:sz w:val="(\d+)"/) || [])[1] || 0),
  };
}

export function parseParagraphs(docXml, relsXml = "") {
  const rels = Object.fromEntries([...relsXml.matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)].map(m => [m[1], m[2]]));
  const body = docXml.slice(docXml.indexOf("<w:body>") + 8, docXml.indexOf("</w:body>"));
  return [...body.matchAll(/<w:p(?: [^>]*)?>[\s\S]*?<\/w:p>|<w:p\/>/g)].map((m, i) => {
    const x = m[0];
    const ppr = (x.match(/<w:pPr>([\s\S]*?)<\/w:pPr>/) || [, ""])[1];
    const runs = [];
    const re = /<w:hyperlink r:id="([^"]+)"[^>]*>([\s\S]*?)<\/w:hyperlink>|<w:r>([\s\S]*?)<\/w:r>/g;
    let mm;
    while ((mm = re.exec(x))) {
      if (mm[1]) for (const r of mm[2].matchAll(/<w:r>([\s\S]*?)<\/w:r>/g)) runs.push({ ...runInfo(r[1]), url: rels[mm[1]] });
      else runs.push(runInfo(mm[3]));
    }
    return {
      index: i + 1, runs, text: runs.map(r => r.text).join(""),
      border: (ppr.match(/<w:bottom [^>]*w:sz="(\d+)"/) || [])[1],
      tab: (ppr.match(/<w:tab w:val="(\w+)" w:pos="(\d+)"/) || []).slice(1).join(":"),
    };
  });
}

/** Parse a DOCX produced in the November layout into the structured résumé model. */
export function parseResumeDocx(buf) {
  const zip = readZip(buf);
  const paras = parseParagraphs(zip.get("word/document.xml").toString("utf8"), (zip.get("word/_rels/document.xml.rels") || "").toString("utf8"));
  const out = { schema: 1, name: "", headline: "", contact: [], summary: "", sections: [] };
  let section = null, entry = null, role = null;
  const seen = new Set();
  const uid = (base) => { let id = base, n = 2; while (seen.has(id)) id = base + "-" + n++; seen.add(id); return id; };
  const sid = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);
  for (const para of paras) {
    const t = para.text.trim();
    if (!t) continue;
    const r0 = para.runs[0] || {};
    if (!out.name && r0.size === 40) { out.name = t; continue; }
    if (!out.headline && !section && r0.size === 23) { out.headline = t; continue; }
    if (para.border === "18") {
      out.contact = para.runs.filter(r => r.text.trim() && r.text.trim() !== "•").map(r => (r.url ? { text: r.text.trim(), url: r.url } : { text: r.text.trim() }));
      continue;
    }
    if (para.border === "4") {
      const title = t.replace(/\s+/g, " ");
      const kind = /experience/i.test(title) ? "experience" : /skill/i.test(title) ? "skills" : /project/i.test(title) ? "projects" : /education/i.test(title) ? "education" : "other";
      section = { id: uid(kind), kind, title, ...(kind === "skills" || kind === "education" ? { rows: [] } : { entries: [] }) };
      out.sections.push(section); entry = role = null;
      continue;
    }
    if (!section) { out.summary = out.summary ? out.summary + " " + t : t; continue; }
    if (para.tab.startsWith("left:300")) {
      const text = para.runs.slice(1).map(r => r.text).join("").replace(/^\t/, "").trim();
      const target = role || entry;
      if (target) target.bullets.push({ id: uid((target.id) + ".b" + (target.bullets.length + 1)), text, source_paragraph: para.index });
      continue;
    }
    if (para.tab.startsWith("left:2350")) {
      const [label, ...rest] = para.text.split("\t");
      section.rows.push({ id: uid("skill-" + sid(label)), label: label.trim(), text: rest.join(" ").trim() });
      continue;
    }
    if (para.tab.startsWith("right")) {
      const [left, ...dates] = para.text.split("\t");
      const d = dates.join(" ").trim();
      if (section.kind === "education") { section.rows.push({ id: uid("edu-" + sid(left)), text: left.trim(), dates: d }); continue; }
      if (r0.size === 22) {
        const parts = left.split(/\s{2,}\|\s{2,}/);
        const link = para.runs.find(r => r.url)?.url;
        entry = { id: uid(sid(parts[0])), org: parts[0].trim(), title: (parts[1] || "").trim(), dates: d, description: "", bullets: [], roles: [] };
        if (link) entry.link = link;
        section.entries.push(entry); role = null;
      } else if (entry) {
        role = { id: uid(entry.id + "." + sid(left)), title: left.trim(), dates: d, bullets: [] };
        entry.roles.push(role);
      }
      continue;
    }
    if (r0.italic && entry && !role && !entry.bullets.length) { entry.description = t; continue; }
  }
  return out;
}

// ---------- builder ----------
const F = '<w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>';
const RUN = (text, { b = false, i = false, color = "222222", sz = 20, spacing, tab = false, u = false }: any = {}) =>
  `<w:r><w:rPr>${F}${b ? "<w:b/>" : '<w:b w:val="0"/>'}${i ? "<w:i/>" : '<w:i w:val="0"/>'}<w:color w:val="${color}"/>${spacing ? `<w:spacing w:val="${spacing}"/>` : ""}<w:sz w:val="${sz}"/>${u ? '<w:u w:val="single"/>' : ""}</w:rPr>${tab ? "<w:tab/>" : ""}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
const PARA = ({ after, line = 230, tabs, ind = '<w:ind w:left="0"/>', border, sz = 20 }: any, runs: string) =>
  `<w:p><w:pPr>${border || ""}${tabs ? `<w:tabs>${tabs}</w:tabs>` : ""}<w:spacing w:before="0" w:after="${after}" w:line="${line}" w:lineRule="exact"/>${ind}<w:rPr>${F}<w:sz w:val="${sz}"/></w:rPr></w:pPr>${runs}</w:p>`;
const RIGHT = '<w:tab w:val="right" w:pos="10178"/>';
const SEP = (text) => RUN(text, { color: "A9BCD0", sz: 20 });
const HEADING_BORDER = '<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="2" w:color="A9BCD0"/></w:pBdr>';
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

export function buildDocumentXml(resume) {
  const rels = [];
  const link = (url, runXml) => { rels.push(url); return `<w:hyperlink r:id="rIdL${rels.length}" w:history="1">${runXml}</w:hyperlink>`; };
  const ps = [];
  ps.push(PARA({ after: 35, line: 460, sz: 40 }, RUN(resume.name || "", { b: true, color: "1F4E79", sz: 40, spacing: 40 })));
  ps.push(PARA({ after: 40, line: 265, sz: 23 }, RUN(resume.headline || "", { color: "5A6270", sz: 23 })));
  const contact = (resume.contact || []).map((c, i) => (i ? RUN("  •  ", { color: "A9BCD0", sz: 18 }) : "") +
    (c.url ? link(c.url, RUN(c.text, { color: "5A6270", sz: 18 })) : RUN(c.text, { color: "5A6270", sz: 18 }))).join("");
  ps.push(PARA({ after: 80, sz: 18, border: '<w:pBdr><w:bottom w:val="single" w:sz="18" w:space="6" w:color="1F4E79"/></w:pBdr>' }, contact));
  ps.push(PARA({ after: 150 }, RUN(resume.summary || "")));
  const sections = resume.sections || [];
  sections.forEach((sec, si) => {
    const lastSection = si === sections.length - 1;
    ps.push(PARA({ after: sec.kind === "experience" ? 110 : 60, border: HEADING_BORDER }, RUN(String(sec.title || "").toUpperCase(), { b: true, color: "1F4E79", spacing: 32 })));
    const bullet = (text, after) => PARA({ after, tabs: '<w:tab w:val="left" w:pos="300"/>', ind: '<w:ind w:left="300" w:hanging="220"/>' },
      RUN("•", { color: "1F4E79" }) + RUN(text, { tab: true }));
    if (sec.kind === "skills") {
      sec.rows.forEach((r, i) => ps.push(PARA({ after: i === sec.rows.length - 1 ? (lastSection ? 0 : 150) : 22, tabs: '<w:tab w:val="left" w:pos="2350"/>', ind: '<w:ind w:left="2350" w:hanging="2350"/>' },
        RUN(r.label, { b: true, color: "1F4E79" }) + RUN(r.text, { tab: true }))));
      return;
    }
    if (sec.kind === "education" || sec.rows) {
      (sec.rows || []).forEach((r, i) => ps.push(PARA({ after: i === sec.rows.length - 1 ? (lastSection ? 0 : 150) : 10, tabs: RIGHT },
        RUN(r.text, { b: true }) + RUN(r.dates || "", { i: true, color: "5A6270", tab: true }))));
      return;
    }
    const entries = sec.entries || [];
    const projects = sec.kind === "projects";
    entries.forEach((e, ei) => {
      const lastEntry = ei === entries.length - 1;
      const endGap = lastEntry ? (lastSection ? 0 : 150) : projects ? 30 : 100;
      const titleRun = e.title ? SEP("   |   ") + (e.link ? link(e.link, RUN(e.title, { b: true, color: "1F4E79", u: true })) : RUN(e.title, { b: true })) : "";
      ps.push(PARA({ after: 10, tabs: RIGHT, sz: 22 }, RUN(e.org, { b: true, color: "1F4E79", sz: 22 }) + titleRun + RUN(e.dates || "", { color: "5A6270", tab: true })));
      if (e.description) ps.push(PARA({ after: 30 }, RUN(e.description, { i: true, color: "5A6270" })));
      const roles = e.roles || [];
      const own = e.bullets || [];
      own.forEach((b, bi) => ps.push(bullet(b.text, bi === own.length - 1 ? (roles.length ? 40 : endGap) : 14)));
      roles.forEach((r, ri) => {
        ps.push(PARA({ after: 10, tabs: RIGHT }, RUN(r.title, { b: true }) + RUN(r.dates || "", { i: true, color: "5A6270", tab: true })));
        (r.bullets || []).forEach((b, bi) => ps.push(bullet(b.text, bi === r.bullets.length - 1 ? (ri === roles.length - 1 ? endGap : 40) : 14)));
      });
    });
  });
  const sect = '<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="580" w:right="864" w:bottom="500" w:left="864" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:space="720" w:num="1"/></w:sectPr>';
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>${ps.join("")}${sect}</w:body></w:document>`;
  return { xml, rels };
}

const TEMPLATE_DIR = () => path.join(REPO_ROOT, "workbench", "template");

/** Deterministic DOCX bytes for a structured résumé, using the archived package parts of the November layout. */
export function buildDocx(resume, { title = profile().name, created = "2026-11-25T00:00:00Z" }: any = {}) {
  const { xml, rels } = buildDocumentXml(resume);
  return packDocx(xml, rels, { title, created });
}

/** Cover letter in the same visual identity as the résumé: name, headline-style contact rule, date, recipient, paragraphs. */
export function buildLetterDocx(letter, { created = "2026-11-25T00:00:00Z" }: any = {}) {
  const rels = [];
  const link = (url, runXml) => { rels.push(url); return `<w:hyperlink r:id="rIdL${rels.length}" w:history="1">${runXml}</w:hyperlink>`; };
  const ps = [];
  ps.push(PARA({ after: 35, line: 460, sz: 40 }, RUN(letter.name || "", { b: true, color: "1F4E79", sz: 40, spacing: 40 })));
  const contact = (letter.contact || []).map((c, i) => (i ? RUN("  •  ", { color: "A9BCD0", sz: 18 }) : "") +
    (c.url ? link(c.url, RUN(c.text, { color: "5A6270", sz: 18 })) : RUN(c.text, { color: "5A6270", sz: 18 }))).join("");
  ps.push(PARA({ after: 360, sz: 18, border: '<w:pBdr><w:bottom w:val="single" w:sz="18" w:space="6" w:color="1F4E79"/></w:pBdr>' }, contact));
  if (letter.date) ps.push(PARA({ after: 200, line: 276, sz: 21 }, RUN(letter.date, { color: "5A6270", sz: 21 })));
  for (const line of String(letter.recipient || "").split("\n").filter(Boolean)) ps.push(PARA({ after: 0, line: 276, sz: 21 }, RUN(line, { sz: 21 })));
  if (letter.recipient) ps.push(PARA({ after: 200, line: 276, sz: 21 }, ""));
  for (const para of letter.paragraphs || []) {
    const lines = String(para.text || "").split("\n");
    lines.forEach((ln, i) => ps.push(PARA({ after: i === lines.length - 1 ? 200 : 0, line: 300, sz: 21 }, RUN(ln, { sz: 21 }))));
  }
  const sect = '<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="900" w:right="1134" w:bottom="900" w:left="1134" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:space="720" w:num="1"/></w:sectPr>';
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>${ps.join("")}${sect}</w:body></w:document>`;
  return packDocx(xml, rels, { title: `${letter.name || profile().name} – cover letter`, created });
}

function packDocx(xml, rels, { title = profile().name, created = "2026-11-25T00:00:00Z" }: any = {}) {
  const dir = TEMPLATE_DIR();
  const read = (n) => fs.readFileSync(path.join(dir, n));
  const relXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    rels.map((u, i) => `<Relationship Id="rIdL${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(u)}" TargetMode="External"/>`).join("") +
    `<Relationship Id="rIdS1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdS2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/><Relationship Id="rIdS3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/><Relationship Id="rIdS4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable" Target="fontTable.xml"/></Relationships>`;
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(title)}</dc:title><dc:creator>${esc(profile().name)}</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${created}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${created}</dcterms:modified></cp:coreProperties>`;
  return writeZip([
    ["[Content_Types].xml", read("[Content_Types].xml")],
    ["_rels/.rels", read("_rels/.rels")],
    ["docProps/app.xml", read("docProps/app.xml")],
    ["docProps/core.xml", core],
    ["word/document.xml", xml],
    ["word/_rels/document.xml.rels", relXml],
    ["word/styles.xml", read("word/styles.xml")],
    ["word/settings.xml", read("word/settings.xml")],
    ["word/fontTable.xml", read("word/fontTable.xml")],
    ["word/theme/theme1.xml", read("word/theme/theme1.xml")],
  ]);
}

/** Plain text in reading order (used for diffs, hashes of visible content and fidelity checks). */
export function resumeLines(r) {
  const L = [];
  const add = (key, text) => L.push({ key, text });
  add("name", r.name); add("headline", r.headline);
  add("contact", (r.contact || []).map(c => c.text).join("  •  ")); add("summary", r.summary);
  for (const s of r.sections || []) {
    add(`${s.id}`, String(s.title).toUpperCase());
    for (const row of s.rows || []) add(`${s.id}/${row.id}`, s.kind === "skills" ? `${row.label}\t${row.text}` : `${row.text}\t${row.dates || ""}`);
    for (const e of s.entries || []) {
      add(`${s.id}/${e.id}`, `${e.org}${e.title ? "   |   " + e.title : ""}\t${e.dates || ""}`);
      if (e.description) add(`${s.id}/${e.id}/description`, e.description);
      for (const b of e.bullets || []) add(`${s.id}/${e.id}/${b.id}`, "•\t" + b.text);
      for (const ro of e.roles || []) {
        add(`${s.id}/${e.id}/${ro.id}`, `${ro.title}\t${ro.dates || ""}`);
        for (const b of ro.bullets || []) add(`${s.id}/${e.id}/${ro.id}/${b.id}`, "•\t" + b.text);
      }
    }
  }
  return L;
}
