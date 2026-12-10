import "dotenv/config";
import express from "express";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import cors from "cors";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import { execSync } from "child_process";
import multer from "multer";
import PizZip from "pizzip";
import Docxtemplater from "docxtemplater";
import mammoth from "mammoth";
import puppeteer from "puppeteer-core";
import { PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";
import { readBarcodes } from "zxing-wasm/reader";
import { createWorker } from "tesseract.js";
import { randomBytes, createHash } from "node:crypto";
import { registerExcelGen } from "./excel_gen.js";

// Locate a Chromium-based browser for Puppeteer. Paths vary by machine
// (dev box vs. the 192.168.1.135 server), so probe common locations and
// allow an override via the BROWSER_PATH env var.
function resolveBrowserPath() {
  const candidates = [
    process.env.BROWSER_PATH,
    // Linux (the 192.168.1.135 server runs Ubuntu)
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
    // Windows (dev box)
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

const EDGE_PATH = resolveBrowserPath();
if (!EDGE_PATH) {
  console.warn("[pdf] No Chromium browser found. HTML→PDF generation will fail. Set BROWSER_PATH to msedge.exe or chrome.exe.");
} else {
  console.log(`[pdf] Using browser: ${EDGE_PATH}`);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JWT_SECRET = process.env.JWT_SECRET || "sns-erp-2025-secret-key";
// Shared secret for Odoo->ERP single sign-on. Must match sunandsun_ui.sso_secret
// on the Odoo side. Set it in .env (never commit). If empty, /auth/sso is off.
const SSO_SECRET = process.env.SSO_SECRET || "";
const PORT = 3001;

const app = express();
app.use(cors());
app.use(express.json({ limit: "25mb" }));

// ── DATABASE ──────────────────────────────────────────────────────
const db = new Database(path.join(__dirname, "erp_auth.db"));

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT    NOT NULL,
    email        TEXT    UNIQUE NOT NULL COLLATE NOCASE,
    password_hash TEXT   NOT NULL,
    role         TEXT    NOT NULL DEFAULT 'user',
    created_at   TEXT    DEFAULT (datetime('now')),
    last_login   TEXT
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS email_campaigns (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL,
    sent_at      TEXT    DEFAULT (datetime('now')),
    subject      TEXT    NOT NULL,
    recipients   INTEGER NOT NULL DEFAULT 0,
    sent         INTEGER NOT NULL DEFAULT 0,
    failed       INTEGER NOT NULL DEFAULT 0,
    source       TEXT    DEFAULT 'monday',
    FOREIGN KEY (user_id) REFERENCES users(id)
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS email_templates (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    label      TEXT NOT NULL,
    color      TEXT NOT NULL DEFAULT '#088FC4',
    subject    TEXT NOT NULL,
    body       TEXT NOT NULL DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS bounced_emails (
    email      TEXT PRIMARY KEY,
    event      TEXT NOT NULL,
    reason     TEXT,
    bounced_at TEXT DEFAULT (datetime('now'))
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS email_sends (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id     INTEGER,
    sent_at         TEXT DEFAULT (datetime('now')),
    recipient_email TEXT NOT NULL,
    recipient_name  TEXT,
    subject         TEXT,
    status          TEXT NOT NULL DEFAULT 'sent',
    signature_key   TEXT,
    FOREIGN KEY (campaign_id) REFERENCES email_campaigns(id)
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_email_sends_sent_at ON email_sends(sent_at DESC)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_email_sends_email   ON email_sends(recipient_email)`);

db.exec(`
  CREATE TABLE IF NOT EXISTS contract_templates (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    filename      TEXT NOT NULL,
    file          BLOB NOT NULL,
    variables     TEXT NOT NULL DEFAULT '[]',
    template_type TEXT NOT NULL DEFAULT 'docx',
    created_at    TEXT DEFAULT (datetime('now'))
  )
`);
try { db.exec(`ALTER TABLE contract_templates ADD COLUMN template_type TEXT NOT NULL DEFAULT 'docx'`); } catch {}
try { db.exec(`ALTER TABLE contract_templates ADD COLUMN visible_fields TEXT`); } catch {}
// Fields an admin marked "obligatory" for this template ({ party2_name: true, ... }).
try { db.exec(`ALTER TABLE contract_templates ADD COLUMN required_fields TEXT`); } catch {}
try { db.exec(`ALTER TABLE contract_templates ADD COLUMN default_party1_id INTEGER`); } catch {}
try { db.exec(`ALTER TABLE contract_templates ADD COLUMN default_iban TEXT`); } catch {}

// Every save of a template keeps the previous file, so an edit can be undone.
// Esra's current workflow is to delete the template and upload a new one, which
// loses the old wording entirely; this replaces that.
db.exec(`
  CREATE TABLE IF NOT EXISTS contract_template_versions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id   INTEGER NOT NULL,
    file          BLOB NOT NULL,
    filename      TEXT,
    note          TEXT,
    saved_by      INTEGER,
    saved_by_name TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  )
`);
db.exec(`UPDATE contract_templates SET template_type = 'html' WHERE filename LIKE '%.html' AND template_type = 'docx'`);

// Migration: inject @@payment_schedule@@ into docx templates that have an empty payment table
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      if (xml.includes("@@payment_schedule@@")) continue;
      if (!xml.includes("ÖDEME KONUSU")) continue;
      xml = xml.replace(/<w:tbl\b[\s\S]*?ÖDEME KONUSU[\s\S]*?<\/w:tbl>/,
        "<w:p><w:r><w:t>@@payment_schedule@@</w:t></w:r></w:p>");
      if (!xml.includes("@@payment_schedule@@")) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration] injected @@payment_schedule@@ into template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration: remove leftover empty static tables from docx templates that have @@payment_schedule@@
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      if (!xml.includes("@@payment_schedule@@")) continue;
      const before = xml;
      xml = xml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, match => {
        const hasText = /<w:t(?:\s[^>]*)?>([^<\s][^<]*)/.test(match);
        return hasText ? match : "";
      });
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration2] removed empty tables from template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration2] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 3: remove tables whose cells contain only whitespace / non-breaking spaces / XML entities
// (Migration 2 missed these because &# entity chars were counted as non-whitespace)
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      if (!xml.includes("@@payment_schedule@@")) continue;
      const before = xml;
      xml = xml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, match => {
        const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
        let text = "", m2;
        while ((m2 = re.exec(match)) !== null) text += m2[1];
        text = text.replace(/&#\d+;|&[a-zA-Z]+;/g, "").replace(/\s/g, "");
        return text.length > 0 ? match : "";
      });
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration3] removed whitespace-only tables from template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration3] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 4: remove any table immediately before @@payment_schedule@@ regardless of content
// (Migration 3 still misses it — ghost table has content that passes entity stripping)
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      if (!xml.includes("@@payment_schedule@@")) continue;
      const before = xml;
      // Remove any <w:tbl> block that is immediately followed (allowing empty paragraphs between)
      // by the paragraph containing @@payment_schedule@@
      xml = xml.replace(
        /<w:tbl\b[\s\S]*?<\/w:tbl>((?:\s*<w:p\b[^>]*>(?:(?!<w:t[ >])[\s\S])*?<\/w:p>)*\s*<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?@@payment_schedule@@[\s\S]*?<\/w:p>)/,
        '$1'
      );
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration4] removed ghost table before @@payment_schedule@@ in template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration4] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 5: find the last <w:tbl> before @@payment_schedule@@ and remove it directly
// No regex guessing — plain string search, works regardless of table content
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      const schedIdx = xml.indexOf("@@payment_schedule@@");
      if (schedIdx === -1) continue;
      const lastTblOpen = xml.lastIndexOf("<w:tbl", schedIdx);
      if (lastTblOpen === -1) continue;
      const tblCloseIdx = xml.indexOf("</w:tbl>", lastTblOpen);
      if (tblCloseIdx === -1) continue;
      const tblEnd = tblCloseIdx + "</w:tbl>".length;
      const before = xml;
      xml = xml.substring(0, lastTblOpen) + xml.substring(tblEnd);
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration5] removed ghost table before @@payment_schedule@@ in template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration5] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 6: remove all tables from header/footer XML files — they repeat on every page
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const hfFiles = Object.keys(zip.files).filter(f => /^word\/(header|footer)\d*\.xml$/.test(f));
      if (hfFiles.length === 0) continue;
      let changed = false;
      for (const fname of hfFiles) {
        const f = zip.file(fname);
        if (!f) continue;
        let xml = f.asText();
        if (!xml.includes("<w:tbl")) continue;
        const before = xml;
        xml = xml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, "");
        if (xml === before) continue;
        zip.file(fname, xml);
        changed = true;
        console.log(`[migration6] removed ghost table from ${fname} in template ${tpl.id}`);
      }
      if (!changed) continue;
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
    } catch (e) {
      console.error(`[migration6] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 7: keep EK-1 heading with table — add keepNext + pageBreakBefore to EK-1 paragraph
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      if (!xml.includes("EK-1") || !xml.includes("@@payment_schedule@@")) continue;
      const before = xml;
      xml = xml.replace(
        /<w:p(\b[^>]*)>((?:(?!<\/w:p>)[\s\S])*?EK-1(?:(?!<\/w:p>)[\s\S])*?)<\/w:p>/,
        (match, attrs, content) => {
          if (content.includes('<w:keepNext/>')) return match;
          const inject = '<w:keepNext/><w:pageBreakBefore/>';
          if (content.includes('<w:pPr>'))
            return `<w:p${attrs}>${content.replace('<w:pPr>', `<w:pPr>${inject}`)}</w:p>`;
          return `<w:p${attrs}><w:pPr>${inject}</w:pPr>${content}</w:p>`;
        }
      );
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration7] added keepNext+pageBreak to EK-1 heading in template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration7] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 8: inject vakifbank_clause placeholder at end of bonus deadline paragraph
// Searches for static phrase "hesab" + "na ödenecektir" (avoids variable split-run issues)
// Uses [[vakifbank_clause]] for docxtemplater templates, @@vakifbank_clause@@ for legacy
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      if (!xml.includes("\xF6denecektir") && !xml.includes("ödenecektir")) continue;
      if (xml.includes("vakifbank_clause")) continue;
      const paraRe = /<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?hesab[\s\S]{1,10}na\s+\xF6denecektir(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/;
      const paraMatch = xml.match(paraRe);
      if (!paraMatch) continue;
      const isDocx = xml.includes("[[") || !xml.includes("@@");
      const tag = isDocx ? "[[vakifbank_clause]]" : "@@vakifbank_clause@@";
      const before = xml;
      xml = xml.replace(paraRe, m =>
        m.replace(/<\/w:p>$/, `<w:r><w:t xml:space="preserve">${tag}</w:t></w:r></w:p>`)
      );
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration8] injected ${tag} into bonus deadline paragraph in template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration8] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 9: move vakifbank_clause tag from separate <w:r> into the last <w:t> of the paragraph
// so the sentence inherits the surrounding text's font and size
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      if (!xml.includes("vakifbank_clause")) continue;
      const before = xml;
      // Pattern: separate <w:r> containing only the vakifbank tag, just before </w:p>
      // Move the tag inside the preceding </w:t> so it shares that run's formatting
      xml = xml.replace(
        /(<\/w:t>)(<\/w:r>(?:\s*<w:bookmarkEnd[^\/]*\/>)*\s*)<w:r><w:t[^>]*>((?:@@|[[][[])\s*vakifbank_clause\s*(?:@@|\]\]))<\/w:t><\/w:r>(<\/w:p>)/g,
        (_, closet, closeRun, tag, closeP) => `${tag}${closet}${closeRun}${closeP}`
      );
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration9] moved vakifbank_clause inside last text run in template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration9] failed for template ${tpl.id}:`, e.message);
    }
  }
}

// Migration 10: add leading space before "gün" text runs in template
// so [[sb1ddl]] = "60" renders as "60 gün" instead of "60gün"
{
  const templates = db.prepare("SELECT id, file FROM contract_templates WHERE template_type = 'docx'").all();
  for (const tpl of templates) {
    try {
      const zip = new PizZip(tpl.file);
      const xmlFile = zip.file("word/document.xml");
      if (!xmlFile) continue;
      let xml = xmlFile.asText();
      const before = xml;
      // Match <w:t> (with or without attributes) whose content starts immediately with gün
      xml = xml.replace(/(<w:t(?:\s[^>]*)?>)(gün)/g, '<w:t xml:space="preserve"> $2');
      if (xml === before) continue;
      zip.file("word/document.xml", xml);
      const updated = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
      db.prepare("UPDATE contract_templates SET file = ? WHERE id = ?").run(updated, tpl.id);
      console.log(`[migration10] added space before gün run in template ${tpl.id}`);
    } catch (e) {
      console.error(`[migration10] failed for template ${tpl.id}:`, e.message);
    }
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS contracts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id INTEGER,
    template_name TEXT,
    data        TEXT NOT NULL,
    created_by  INTEGER,
    created_by_name TEXT,
    created_at  TEXT DEFAULT (datetime('now'))
  )
`);
// Migration: add created_by_name if it doesn't exist yet
try { db.exec(`ALTER TABLE contracts ADD COLUMN created_by_name TEXT`); } catch {}

// ── SUN GROUP COMPANIES (DB-backed, editable from Settings) ──────
db.exec(`
  CREATE TABLE IF NOT EXISTS contract_companies (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    short       TEXT NOT NULL DEFAULT '',
    tax_office  TEXT NOT NULL DEFAULT '',
    tax_no      TEXT NOT NULL DEFAULT '',
    address     TEXT NOT NULL DEFAULT '',
    iban        TEXT NOT NULL DEFAULT '',
    sort_order  INTEGER NOT NULL DEFAULT 0,
    is_default  INTEGER NOT NULL DEFAULT 0
  )
`);
try { db.exec(`ALTER TABLE contract_companies ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0`); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS dropdown_options (id INTEGER PRIMARY KEY AUTOINCREMENT, dropdown_key TEXT NOT NULL, value TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
try { db.exec(`ALTER TABLE dropdown_options ADD COLUMN hidden INTEGER DEFAULT 0`); } catch {}
try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_dropdown_options ON dropdown_options (dropdown_key, value)`); } catch {}
// Seed the defaults ONCE, not on every boot. This used to re-run at every
// start, so an option Esra deleted came back the next time the service was
// restarted — she reported deleting the same three entries repeatedly.
db.exec(`CREATE TABLE IF NOT EXISTS app_flags (key TEXT PRIMARY KEY, value TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
{
  const seeded = db.prepare("SELECT 1 FROM app_flags WHERE key='dropdown_defaults_seeded'").get();
  // An existing install already has its options — and may have deliberately
  // deleted some. Mark it seeded without inserting, so upgrading does not
  // resurrect them one last time.
  if (!seeded && db.prepare("SELECT COUNT(*) c FROM dropdown_options").get().c > 0) {
    db.prepare("INSERT INTO app_flags (key, value) VALUES ('dropdown_defaults_seeded', datetime('now'))").run();
    console.log("[dropdown-options] existing options found — marked seeded, nothing added");
  } else if (!seeded) {
    const ins = db.prepare("INSERT OR IGNORE INTO dropdown_options (dropdown_key, value) VALUES (?,?)");
    for (const v of ["Projenin onaylanmasını takip eden","Hakedişin tamamının müşteri hesabına yatmasını takip eden","Hakedişin kısmen ya da tamamının müşteri hesabına yatmasını takip eden"]) { ins.run("deadline_type", v); }
    for (const v of ["onaylanan destek","onaylanan kredi","sağlanan fayda"]) { ins.run("success_bonus_type", v); }
    db.prepare("INSERT INTO app_flags (key, value) VALUES ('dropdown_defaults_seeded', datetime('now'))").run();
    console.log("[dropdown-options] defaults seeded (first run only)");
  }
}

// ── COMPANY IBANs (multiple IBANs per company) ────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS company_ibans (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    label      TEXT NOT NULL DEFAULT '',
    iban       TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0
  )
`);
// Migrate any existing single IBANs from contract_companies into company_ibans
{
  const toMigrate = db.prepare("SELECT id, iban FROM contract_companies WHERE iban != ''").all();
  for (const c of toMigrate) {
    const already = db.prepare("SELECT COUNT(*) as n FROM company_ibans WHERE company_id=?").get(c.id).n;
    if (!already) db.prepare("INSERT INTO company_ibans (company_id, label, iban, is_default) VALUES (?,?,?,1)").run(c.id, "", c.iban);
  }
}

// Seed known companies if table is empty
const companyCount = db.prepare("SELECT COUNT(*) as c FROM contract_companies").get().c;
if (companyCount === 0) {
  const ins = db.prepare("INSERT INTO contract_companies (name,short,tax_office,tax_no,address,iban,sort_order) VALUES (?,?,?,?,?,?,?)");
  ins.run("Sun Proje Tercüme Danışmanlık Eğt. İth. İhr. ve San. Tic. Ltd. Şti.","Sun Proje","Doğanbey Vergi Dairesi","782 053 6086","Ümit Mah. 2545. Sok. No:11 Çankaya ANKARA","TR10 0010 0068 1460 8882 1500 1",1);
  ins.run("Analiz Kariyer Danışmanlık Eğt. Özel İstih. ve İns. Kay. Turz. Bil. Yaz. Tic. Ltd. Şti.","Analiz Kariyer","Doğanbey Vergi Dairesi","068 083 9717","Aşağı Öveçler Mah. 1324. Cad. 37/4 Çankaya ANKARA","TR18 0010 0068 1690 9836 9500 1",2);
  ins.run("Sun ve Sun Danışmanlık Bilişim San. ve Tic. A.Ş.","Sun ve Sun A.Ş.","","","","",3);
}

// ── ATTENDANCE TRACKER ──────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS attendance_employees (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT UNIQUE NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 99
  );
  CREATE TABLE IF NOT EXISTS attendance_records (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    employee    TEXT NOT NULL,
    date        TEXT NOT NULL,
    check_in    TEXT DEFAULT '',
    check_out   TEXT DEFAULT '',
    type        TEXT DEFAULT '',
    leave_start TEXT DEFAULT '',
    leave_end   TEXT DEFAULT '',
    half_with   TEXT DEFAULT '',
    lunch_break INTEGER DEFAULT 0,
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(employee, date)
  );
`);
// start/end date per tracked employee (end = last working day). People with an end date stay in the data
// but disappear from the table, dashboard and reports for every month after it (and before their start).
if (!db.prepare("PRAGMA table_info(attendance_employees)").all().some(c => c.name === "end_date")) {
  db.exec("ALTER TABLE attendance_employees ADD COLUMN start_date TEXT DEFAULT ''");
  db.exec("ALTER TABLE attendance_employees ADD COLUMN end_date TEXT DEFAULT ''");
  const setD = db.prepare("UPDATE attendance_employees SET start_date = ?, end_date = ? WHERE name = ?");
  setD.run("", "2026-06-29", "Şura Kurtoğlu");
  setD.run("", "2026-09-07", "Ece Zaloğlu");
  setD.run("2026-09-07", "", "Majd Aguir");
  setD.run("2026-09-01", "", "Beyza Eda Ersoy");
}
if (db.prepare("SELECT COUNT(*) as c FROM attendance_employees").get().c === 0) {
  const ins = db.prepare("INSERT INTO attendance_employees (name, sort_order) VALUES (?, ?)");
  [
    "Esra Serin", "Merve Çöloğlu", "Sude Solakoğlu", "Şura Kurtoğlu",
    "Anis Nakib", "Moez Cherni", "Mohamed Ali Naguez", "Gökçe Kurnaz",
  ].forEach((name, i) => ins.run(name, i + 1));
}

// ── Attendance monthly sheet (puantaj): one cell per person per day ─────────────────────────────
// Sits ON TOP of attendance_records (the old check-in/out entries stay untouched). A cell only exists once someone
// changes it; everything else is derived: Mon–Sat = M, Sunday = HT, public holiday = RT (attendance_holidays).
// emp_key = "o:<Odoo hr.employee id>" (or "n:<name>" when Odoo is not reachable).
db.exec(`
  CREATE TABLE IF NOT EXISTS attendance_sheet (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    emp_key    TEXT NOT NULL,
    emp_name   TEXT DEFAULT '',
    date       TEXT NOT NULL,
    code       TEXT DEFAULT '',
    multinet   INTEGER,
    travel     INTEGER,
    worked     INTEGER,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_by TEXT DEFAULT '',
    UNIQUE(emp_key, date)
  );
  -- per person per month: overtime added by hand (minutes) and the discretionary decision for Total status / Hourly leave /
  -- Overtime: 'include' = counted this month, 'carry' = moved to next month (the amount carried is frozen in *_carry)
  CREATE TABLE IF NOT EXISTS attendance_month (
    emp_key     TEXT NOT NULL,
    ym          TEXT NOT NULL,
    added_ot    INTEGER DEFAULT 0,
    net_dec     TEXT DEFAULT '',
    leave_dec   TEXT DEFAULT '',
    ot_dec      TEXT DEFAULT '',
    net_carry   INTEGER DEFAULT 0,
    leave_carry INTEGER DEFAULT 0,
    ot_carry    INTEGER DEFAULT 0,
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_by  TEXT DEFAULT '',
    PRIMARY KEY (emp_key, ym)
  );
  CREATE TABLE IF NOT EXISTS attendance_holidays (
    date    TEXT PRIMARY KEY,
    name_tr TEXT NOT NULL,
    name_en TEXT DEFAULT '',
    half    INTEGER DEFAULT 0
  );
`);
// 2 Dec 2026: third box "Worked" (NULL = automatic: worked on M / ½RT days) - existing databases get the column here
try { db.exec(`ALTER TABLE attendance_sheet ADD COLUMN worked INTEGER`); } catch {}
if (db.prepare("SELECT COUNT(*) as c FROM attendance_holidays").get().c === 0) {
  // official Turkish public holidays; half = arife (afternoon off). Religious holidays follow the Diyanet calendar.
  const ins = db.prepare("INSERT INTO attendance_holidays (date, name_tr, name_en, half) VALUES (?, ?, ?, ?)");
  [
    ["2026-01-01", "Yılbaşı", "New Year's Day", 0],
    ["2026-03-19", "Ramazan Bayramı Arifesi", "Eid al-Fitr Eve", 1],
    ["2026-03-20", "Ramazan Bayramı 1. Gün", "Eid al-Fitr Day 1", 0],
    ["2026-03-21", "Ramazan Bayramı 2. Gün", "Eid al-Fitr Day 2", 0],
    ["2026-03-22", "Ramazan Bayramı 3. Gün", "Eid al-Fitr Day 3", 0],
    ["2026-04-23", "Ulusal Egemenlik ve Çocuk Bayramı", "National Sovereignty and Children's Day", 0],
    ["2026-05-01", "Emek ve Dayanışma Günü", "Labour and Solidarity Day", 0],
    ["2026-05-19", "Atatürk'ü Anma, Gençlik ve Spor Bayramı", "Youth and Sports Day", 0],
    ["2026-05-26", "Kurban Bayramı Arifesi", "Eid al-Adha Eve", 1],
    ["2026-05-27", "Kurban Bayramı 1. Gün", "Eid al-Adha Day 1", 0],
    ["2026-05-28", "Kurban Bayramı 2. Gün", "Eid al-Adha Day 2", 0],
    ["2026-05-29", "Kurban Bayramı 3. Gün", "Eid al-Adha Day 3", 0],
    ["2026-05-30", "Kurban Bayramı 4. Gün", "Eid al-Adha Day 4", 0],
    ["2026-07-15", "Demokrasi ve Milli Birlik Günü", "Democracy and National Unity Day", 0],
    ["2026-08-30", "Zafer Bayramı", "Victory Day", 0],
    ["2026-10-28", "Cumhuriyet Bayramı Arifesi", "Republic Day Eve", 1],
    ["2026-10-29", "Cumhuriyet Bayramı", "Republic Day", 0],
    ["2027-01-01", "Yılbaşı", "New Year's Day", 0],
    ["2027-03-08", "Ramazan Bayramı Arifesi", "Eid al-Fitr Eve", 1],
    ["2027-03-09", "Ramazan Bayramı 1. Gün", "Eid al-Fitr Day 1", 0],
    ["2027-03-10", "Ramazan Bayramı 2. Gün", "Eid al-Fitr Day 2", 0],
    ["2027-03-11", "Ramazan Bayramı 3. Gün", "Eid al-Fitr Day 3", 0],
    ["2027-04-23", "Ulusal Egemenlik ve Çocuk Bayramı", "National Sovereignty and Children's Day", 0],
    ["2027-05-01", "Emek ve Dayanışma Günü", "Labour and Solidarity Day", 0],
    ["2027-05-15", "Kurban Bayramı Arifesi", "Eid al-Adha Eve", 1],
    ["2027-05-16", "Kurban Bayramı 1. Gün", "Eid al-Adha Day 1", 0],
    ["2027-05-17", "Kurban Bayramı 2. Gün", "Eid al-Adha Day 2", 0],
    ["2027-05-18", "Kurban Bayramı 3. Gün", "Eid al-Adha Day 3", 0],
    ["2027-05-19", "Kurban Bayramı 4. Gün / Gençlik ve Spor Bayramı", "Eid al-Adha Day 4 / Youth and Sports Day", 0],
    ["2027-07-15", "Demokrasi ve Milli Birlik Günü", "Democracy and National Unity Day", 0],
    ["2027-08-30", "Zafer Bayramı", "Victory Day", 0],
    ["2027-10-28", "Cumhuriyet Bayramı Arifesi", "Republic Day Eve", 1],
    ["2027-10-29", "Cumhuriyet Bayramı", "Republic Day", 0],
  ].forEach(h => ins.run(...h));
}

db.exec(`
  CREATE TABLE IF NOT EXISTS canva_config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS canva_designs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    label       TEXT NOT NULL,
    design_id   TEXT NOT NULL,
    slide_index INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT DEFAULT (datetime('now'))
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS program_presentations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    category   TEXT NOT NULL DEFAULT '',
    name       TEXT NOT NULL,
    canva_link TEXT NOT NULL DEFAULT '',
    design_id  TEXT NOT NULL DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  )
`);
// Older DBs were created before the theme column existed; add it if missing.
try { db.exec(`ALTER TABLE program_presentations ADD COLUMN theme TEXT NOT NULL DEFAULT 'blue'`); } catch {}
// Generated-cover fields. A presentation with cover_title set gets its cover
// slide generated (replacing the Canva one); otherwise the Canva cover is kept.
try { db.exec(`ALTER TABLE program_presentations ADD COLUMN cover_color TEXT NOT NULL DEFAULT 'red'`); } catch {}
try { db.exec(`ALTER TABLE program_presentations ADD COLUMN cover_title TEXT NOT NULL DEFAULT ''`); } catch {}
try { db.exec(`ALTER TABLE program_presentations ADD COLUMN cover_subtitle TEXT NOT NULL DEFAULT ''`); } catch {}
// Fixed quotes: the deck already carries its own final pricing page, so the
// generator must NOT replace it with our options. Only the company name is
// entered. The seed runs inside the migration so that un-ticking a quote later
// is not undone on the next restart.
const FIXED_QUOTE_SEED = `UPDATE program_presentations SET fixed_quote=1
   WHERE name LIKE '%Yurt Dışı Pazar Araştırması Raporu'`;
try {
  db.exec(`ALTER TABLE program_presentations ADD COLUMN fixed_quote INTEGER NOT NULL DEFAULT 0`);
  db.prepare(FIXED_QUOTE_SEED).run();
} catch {}

// ── PRICE QUOTES ─ log of every generated Fiyat Teklifi, powering the History
// view. `data` holds the full form payload entered at creation (options, fees,
// notes…); client_name + program_name are denormalised for quick listing.
db.exec(`
  CREATE TABLE IF NOT EXISTS price_quotes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    mode         TEXT NOT NULL DEFAULT 'quote',
    client_name  TEXT,
    program_name TEXT,
    data         TEXT NOT NULL,
    created_by   INTEGER,
    created_by_name TEXT,
    created_at   TEXT DEFAULT (datetime('now'))
  )
`);

// Seed program presentations on first run
if (db.prepare("SELECT COUNT(*) as c FROM program_presentations").get().c === 0) {
  const SEED = [
    // 1 - Genel İmalat & Bilişim
    ["Genel İmalat & Bilişim", "Fiyat Teklifi_Yıllık Danışmanlık",                                 "https://canva.link/h6vfz4blji341lh"],
    // 2 - KOSGEB
    ["KOSGEB", "Fiyat Teklifi_DDX",                                                                  "https://canva.link/kl1nd04h9tnvuil"],
    ["KOSGEB", "Fiyat Teklifi_Girişimci Destek Programı",                                            "https://canva.link/ge0arh0lm1ubo1o"],
    ["KOSGEB", "Fiyat Teklifi_İş Geliştirme Desteği",                                               "https://canva.link/alco513lxup9o1r"],
    ["KOSGEB", "Fiyat Teklifi_Kapasite Geliştirme Destek Programı",                                  "https://canva.link/2xo7evg16s1nplz"],
    ["KOSGEB", "Fiyat Teklifi_Küresel Rekabetçilik Destek Programı",                                 "https://canva.link/vu9t9z77lb8z56l"],
    // 3 - TÜBİTAK
    ["TÜBİTAK", "Fiyat Teklifi_Ar-Ge Destekleri",                                                   "https://canva.link/syqk2j761fo24hv"],
    ["TÜBİTAK", "Fiyat Teklifi_1832 Sanayide Yeşil Dönüşüm",                                        "https://canva.link/8i4k12ixl03at8s"],
    ["TÜBİTAK", "Fiyat Teklifi_1507",                                                                "https://canva.link/y7avs8zx8xnm0qr"],
    // 4 - Ticaret Bakanlığı
    ["Ticaret Bakanlığı", "Fiyat Teklifi_Bilişim Sektörü",                                           "https://canva.link/be58dthymdvebid"],
    ["Ticaret Bakanlığı", "Fiyat Teklifi_İmalat Sektörü",                                            "https://canva.link/9w37thw9klwsrtg"],
    ["Ticaret Bakanlığı", "Fiyat Teklifi_Küresel Tedarik Zinciri",                                   "https://canva.link/80h3sngoyg6xg90"],
    ["Ticaret Bakanlığı", "Fiyat Teklifi_Turquality",                                                "https://canva.link/5gsr2os02use11o"],
    // 5 - Kalkınma Ajansı
    ["Kalkınma Ajansı", "Fiyat Teklifi_SoGreen",                                                     "https://canva.link/o3k40ciyf7fk8kv"],
    ["Kalkınma Ajansı", "Fiyat Teklifi_SoGreen & 1831 & YTB",                                        "https://canva.link/ntfighndbng4ulm"],
    ["Kalkınma Ajansı", "Fiyat Teklifi_SoGreen & 1831",                                              "https://canva.link/8tn9u9pz2pev1mv"],
    // 6 - Yatırım Teşvik Sistemi
    ["Yatırım Teşvik Sistemi", "Fiyat Teklifi_Türkiye Yüzyılı Hamlesi",                              "https://canva.link/7s5kh1zponovcku"],
    ["Yatırım Teşvik Sistemi", "Fiyat Teklifi_Yeni YTB (Kısa)",                                      "https://canva.link/07m6yydxc1lx0a6"],
    // 7 - Dış Ticaret
    ["Dış Ticaret", "Fiyat Teklifi (Veri Dahil)_Yurt Dışı Pazar Araştırması Raporu",                 "https://canva.link/vnu7ze6lt9hkwc2"],
    ["Dış Ticaret", "Fiyat Teklifi_Yurt Dışı Pazar Araştırması Raporu",                              "https://canva.link/8tae6gvrpmdwf0a"],
    ["Dış Ticaret", "Fiyat Teklifi_Data Analytics",                                                  "https://canva.link/4njhc52fg5r65e8"],
    ["Dış Ticaret", "Fiyat Teklifi_Dış Ticaret Ofisiniz",                                            "https://canva.link/iyid0b4guwys7k7"],
    ["Dış Ticaret", "Fiyat Teklifi_Dış Ticaret Sistem Kurulumu",                                     "https://canva.link/zbubuqfekhqryo2"],
    ["Dış Ticaret", "Fiyat Teklifi_Uluslararası İş Geliştirme",                                      "https://canva.link/gmrxdcs6hwa5lxj"],
    // 8 - Sürdürülebilirlik
    ["Sürdürülebilirlik", "Fiyat Teklifi_1831 Yeşil İnovasyon Teknoloji Mentörlük Çağrısı",          "https://canva.link/s8hcrr5vj36zhnb"],
    ["Sürdürülebilirlik", "Fiyat Teklifi_Karbon Ayak İzi_Sürdürülebilirlik Danışmanlığı",            "https://canva.link/jyqgprbytdb5zjb"],
    ["Sürdürülebilirlik", "Fiyat Teklifi_Sürdürülebilirlik Danışmanlığı",                            "https://canva.link/g1cm034ici5n5lz"],
    ["Sürdürülebilirlik", "Fiyat Teklifi_Sürdürülebilirlik ve 1831",                                 "https://canva.link/yfazdkfu1israco"],
    // 9 - Vergi/SGK
    ["Vergi/SGK", "Fiyat Teklifi_Vergi/SGK",                                                         "https://canva.link/f3u8uurwzv72e4m"],
    // Ar-Ge ve Tasarım Merkezi
    ["Ar-Ge ve Tasarım Merkezi", "Fiyat Teklifi_Ar-Ge Merkezi Yürütme Teknik Destek Danışmanlığı",   "https://canva.link/4sqmv72narwekks"],
    ["Ar-Ge ve Tasarım Merkezi", "Fiyat Teklifi_Ar-Ge Ve Tasarım Merkezi Kurulumu",                  "https://canva.link/y6e24xxhu8bfkc9"],
    // Diğer
    ["Diğer", "Fiyat Teklifi_Patent ve Faydalı Model Danışmanlığı",                                  "https://canva.link/eh06utmbe8v0946"],
    // Teknokent
    ["Teknokent", "Fiyat Teklifi_Teknokent Projesi",                                                 "https://canva.link/lk25nco878c7ler"],
  ];
  const ins = db.prepare("INSERT INTO program_presentations (category, name, canva_link, design_id) VALUES (?,?,?,?)");
  for (const [cat, name, link] of SEED) ins.run(cat, name, link, "");
  // On a fresh DB the migration above ran before these rows existed.
  db.prepare(FIXED_QUOTE_SEED).run();

  // Resolve design IDs in the background
  (async () => {
    const upd = db.prepare("UPDATE program_presentations SET design_id=? WHERE canva_link=?");
    for (const [, , link] of SEED) {
      try {
        const r = await fetch(link, { redirect: "follow", signal: AbortSignal.timeout(10000) });
        const match = r.url.match(/canva\.com\/design\/([A-Za-z0-9_-]+)/);
        if (match) { upd.run(match[1], link); console.log("[presentations] resolved", link, "→", match[1]); }
      } catch { /* skip failed */ }
    }
    console.log("[presentations] all design IDs resolved");
  })();
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const LIBREOFFICE = process.platform === "win32" ? "C:\\Program Files\\LibreOffice\\program\\soffice.exe" : "soffice";
const TMP_DIR = path.join(__dirname, "tmp_contracts");
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR);

// Durable copies of every generated price quote / contract (Ahmet: "downloading
// isn't enough — save it somewhere"). Files are served back via the History
// download links. Kept out of git via .gitignore.
const STORAGE_DIR = path.join(__dirname, "generated_docs");
if (!fs.existsSync(STORAGE_DIR)) fs.mkdirSync(STORAGE_DIR);
try { db.exec(`ALTER TABLE price_quotes ADD COLUMN stored_file TEXT`); } catch {}
try { db.exec(`ALTER TABLE contracts   ADD COLUMN stored_file TEXT`); } catch {}

// Write generated bytes to STORAGE_DIR as "<prefix>_<rowId>.<ext>"; returns the
// filename (recorded in stored_file) or null on failure (never fatal).
function persistGenerated(prefix, rowId, ext, bytes) {
  try {
    const fname = `${prefix}_${rowId}.${ext}`;
    fs.writeFileSync(path.join(STORAGE_DIR, fname), bytes);
    return fname;
  } catch (e) { console.warn("[persist]", e.message); return null; }
}

// Persist the delivered contract artifact (pdf or docx), record it on the row,
// and post the Odoo chatter note. Called once per generation with the final bytes.
function finalizeContractDoc(rowId, ext, bytes, data, user) {
  try {
    const fname = persistGenerated("contract", rowId, ext, Buffer.from(bytes));
    if (fname) db.prepare("UPDATE contracts SET stored_file=? WHERE id=?").run(fname, rowId);
  } catch (e) { console.warn("[contract persist]", e.message); }
  const cName = ((data?.party2_name || "Sozlesme").trim().replace(/[\/:*?"<>|]/g, "") || "Sozlesme");
  notifyOdooChatter(data?.party2_name, user?.name || user?.email, "Sözleşme", data?.odoo_partner_id, {
    name: `${cName}_Sozlesme.${ext}`,
    b64: Buffer.from(bytes).toString("base64"),
    mimetype: ext === "pdf" ? "application/pdf"
      : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    label: "Sözleşmeyi Görüntüle",
  }, user?.email);
  pushDailyPrepToOdoo(); // refresh today's prep counts for the 18:30 report
}

// ── Odoo JSON-RPC (outbound) ──────────────────────────────────────
// Optional: only active when ODOO_URL/DB/USER/API_KEY are set in .env. Used to
// drop a chatter note on the matching company ("Ziynet sent a Price Quote").
let _odooUid = null;
async function odooExec(model, method, args = [], kwargs = {}) {
  const url = process.env.ODOO_URL, dbName = process.env.ODOO_DB,
        user = process.env.ODOO_USER, pass = process.env.ODOO_API_KEY || process.env.ODOO_PASSWORD;
  if (!url || !dbName || !user || !pass) return null; // feature off until creds exist
  const base = url.replace(/\/+$/, "");
  const rpc = async (service, rmethod, rargs) => {
    const r = await fetch(base + "/jsonrpc", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method: rmethod, args: rargs }, id: Date.now() }),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error.data?.message || j.error.message || "odoo rpc error");
    return j.result;
  };
  if (!_odooUid) _odooUid = await rpc("common", "authenticate", [dbName, user, pass, {}]);
  if (!_odooUid) throw new Error("Odoo auth failed");
  return rpc("object", "execute_kw", [dbName, _odooUid, pass, model, method, args, kwargs]);
}

// Best-effort: find the company by name and post a chatter note. Non-blocking;
// swallows every error so document generation is never affected.
// ── Finding a company in Odoo ───────────────────────────────────────────────
// A vergi levhası gives the FULL legal name ("FERZAN MENSUCAT SANAYI VE TICARET
// LIMITED SIRKETI") while Odoo usually stores the short trading name ("Ferzan
// Mensucat"). Odoo's `ilike` is a substring match, so the long form matches
// nothing — which is why quotes were silently posting no chatter note and why
// the tax certificate "found no match". Strip the legal-form words and retry on
// the distinctive leading words.
const LEGAL_FORM_WORDS = new Set([
  "sanayi", "sanayii", "san", "ticaret", "tic", "limited", "ltd", "şirketi",
  "sirketi", "şti", "sti", "anonim", "aş", "as", "a.ş", "a.s", "ve", "ithalat",
  "ihracat", "ith", "ihr", "kollektif", "komandit", "kooperatifi", "kooperatif",
  "dış", "dis", "pazarlama",
]);

function companyCore(name, take = 2) {
  const toks = String(name || "")
    .replace(/[.,]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter(w => !LEGAL_FORM_WORDS.has(w.toLocaleLowerCase("tr")));
  return toks.slice(0, take).join(" ");
}

// Turkish-aware folding + significant words (legal-form words dropped): used to reject wrong fuzzy matches.
const foldTr = x => String(x || "").toLocaleLowerCase("tr").replace(/ı/g, "i").replace(/ç/g, "c").replace(/ğ/g, "g").replace(/ö/g, "o").replace(/ş/g, "s").replace(/ü/g, "u");
const LEGAL_FORM_FOLDED = new Set([...LEGAL_FORM_WORDS].map(foldTr));
const sigTokens = x => foldTr(x).split(/[^a-z0-9]+/).filter(w => w.length > 1 && !LEGAL_FORM_FOLDED.has(w));
// the same company? brand (first significant word) equal and >=75% of the shorter name's words present (abbreviations such as "Sis." ~ "Sistemleri" count)
function confidentMatch(typed, candName) {
  const a = sigTokens(typed), b = sigTokens(candName);
  if (!a.length || !b.length || a[0] !== b[0]) return false;
  const has = (list, w) => list.some(x => x === w || (w.length >= 3 && x.startsWith(w)) || (x.length >= 3 && w.startsWith(x)));
  const common = a.filter(w => has(b, w)).length;
  return common / Math.min(a.length, b.length) >= 0.75;
}

// Returns {ids, matchedBy} — or {disabled:true} when Odoo creds are missing.
async function findOdooPartner({ name, taxNo }) {
  const raw = String(taxNo || "").trim();
  const digits = raw.replace(/\D/g, "");
  if (digits) {
    const byVat = await odooExec("res.partner", "search",
      [[["vat", "in", [raw, digits]]]], { limit: 2 });
    if (byVat === null) return { disabled: true };
    if (byVat.length) return { ids: byVat, matchedBy: "vat" };
  }
  const nm = String(name || "").trim();
  if (!nm) return { ids: [], matchedBy: "" };

  let ids = await odooExec("res.partner", "search",
    [[["is_company", "=", true], ["name", "ilike", nm]]], { limit: 5 });
  if (ids === null) return { disabled: true };
  if (ids.length) return { ids, matchedBy: "name" };

  // Fuzzy fallbacks. A short "core" ("Mim İç") is a SUBSTRING of unrelated names ("Art-Mim İç Mimari ..."), so every candidate is checked
  // against the whole typed name and rejected unless it is really the same company (10 Dec 2026: a quote for "Mim İç ve Dış Mekan Baskı ..." was
  // filed on "Art-Mim İç Mimari ..."). No confident match -> no match: nothing is posted / filled.
  const confident = async idList => {
    if (!idList || !idList.length) return [];
    const rows = await odooExec("res.partner", "read", [idList, ["name"]]);
    return (rows || []).filter(r => confidentMatch(nm, r.name)).map(r => r.id);
  };
  for (const take of [3, 2]) {
    const core = companyCore(nm, take);
    if (core.length < 4) continue;
    const cand = await odooExec("res.partner", "search",
      [[["is_company", "=", true], ["name", "ilike", core]]], { limit: 25 });
    const ok = await confident(cand);
    if (ok.length) return { ids: ok.slice(0, 5), matchedBy: `core:${core}` };
  }
  // last resort: people as well as companies - same confidence rule
  const anyIds = await confident(await odooExec("res.partner", "search", [[["name", "ilike", nm]]], { limit: 25 }));
  if (anyIds.length) return { ids: anyIds.slice(0, 5), matchedBy: "any" };
  console.log(`[odoo match] no confident partner for "${nm}" - nothing will be posted / filled`);
  return { ids: [], matchedBy: "" };
}

// Post a chatter note that actually RENDERS its HTML.
// Odoo 17+ escapes a plain-string `body` handed to message_post — it expects a
// Markup object, which JSON-RPC cannot send, so "<p><b>x</b></p>" shows up as
// literal text in the chatter. Workaround: post a plain-text body (correct on
// its own), then write the HTML onto the created message — mail.message.body is
// an Html field and write() stores it verbatim. If that second call fails the
// note is still perfectly readable, just unformatted.
let _noteSubtypeId = null;
async function odooNoteSubtypeId() {
  if (_noteSubtypeId !== null) return _noteSubtypeId;
  const rows = await odooExec("ir.model.data", "search_read",
    [[["module", "=", "mail"], ["name", "=", "mt_note"]]], { fields: ["res_id"], limit: 1 });
  _noteSubtypeId = rows && rows.length ? rows[0].res_id : false;
  return _noteSubtypeId;
}

// ── Who wrote the note ──────────────────────────────────────────────────
// The ERP talks to Odoo with ONE account (admin), so every chatter note used
// to be authored by "Administrator" while only the body text named the real
// person. Nobody could then delete their own mistakes: Odoo's own-messages
// rule matches author_id, which was never theirs.
//
// So the acting user is resolved to their Odoo partner and set as author_id.
// Matching is by e-mail first; ERP and Odoo logins do not always agree (Esra
// signed in to the ERP as a gmail address for a while), so a name match is
// tried next. If neither resolves, the note is still posted — authored by
// admin, as before — because losing the note would be worse than losing the
// attribution.
const _authorCache = new Map();

async function odooAuthorPartnerId(email, name) {
  const key = `${(email || "").toLowerCase()}|${(name || "").toLowerCase()}`;
  if (_authorCache.has(key)) return _authorCache.get(key);

  let partnerId = null;
  const mail = (email || "").trim().toLowerCase();
  try {
    if (mail) {
      const byMail = await odooExec("res.users", "search_read",
        [["|", ["login", "=ilike", mail], ["email", "=ilike", mail]]],
        { fields: ["id", "name", "partner_id"], limit: 1 });
      if (byMail && byMail.length) partnerId = byMail[0].partner_id?.[0] || null;
    }
    if (!partnerId && (name || "").trim()) {
      const byName = await odooExec("res.users", "search_read",
        [[["name", "=ilike", name.trim()], ["share", "=", false]]],
        { fields: ["id", "name", "partner_id"], limit: 2 });
      // only accept an unambiguous name match
      if (byName && byName.length === 1) partnerId = byName[0].partner_id?.[0] || null;
    }
  } catch (e) {
    console.warn("[odoo chatter] author lookup failed:", e.message);
  }

  if (!partnerId) {
    console.warn(`[odoo chatter] no Odoo user for "${name || ""}" <${mail || "-"}> ` +
      `- note will be authored by the API account`);
  }
  _authorCache.set(key, partnerId);
  return partnerId;
}

// Render the first pages of a PDF to PNG so they can be shown INSIDE the Odoo
// note. Odoo's chatter sanitiser drops <iframe>/<embed>/<object> but keeps
// <img>, so a document can only unfold in place as images (day396 probe).
// Uses poppler's pdftoppm; returns [] on any failure — never fatal, the note is
// still posted with the PDF attached.
function renderPdfPagesToPng(pdfBuffer, maxPages = 5) {
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const base = path.join(STORAGE_DIR, `_pv_${stamp}`);
  const src = `${base}.pdf`;
  const out = [];
  try {
    fs.writeFileSync(src, pdfBuffer);
    // -r 110 keeps a page readable on screen without producing huge files
    execSync(`pdftoppm -png -r 110 -f 1 -l ${maxPages} "${src}" "${base}"`,
             { stdio: "pipe", timeout: 60000 });
    const dir = path.dirname(base);
    const prefix = path.basename(base);
    for (const f of fs.readdirSync(dir).filter(x => x.startsWith(prefix) && x.endsWith(".png")).sort()) {
      const p = path.join(dir, f);
      out.push(fs.readFileSync(p).toString("base64"));
      try { fs.unlinkSync(p); } catch {}
    }
  } catch (e) {
    console.warn("[pdf preview] pdftoppm failed:", e.message);
  } finally {
    try { fs.unlinkSync(src); } catch {}
  }
  return out;
}

// `attachment` (optional): {name, b64, mimetype}. Esra: "I get the note 'Esra
// Serin created a price quote' but I can't access the quote itself — I need a
// 'View Price Quote' like 'View Email'." So the generated PDF is uploaded to
// Odoo and attached to the note: it becomes downloadable straight from the
// company card, with no ERP login needed.
async function odooPostHtmlNote(partnerId, html, attachment = null, authorPartnerId = null) {
  // Create the message directly instead of message_post(). Two reasons:
  //  * message_post NOTIFIES the record's followers — Esra asked that "quote
  //    sent" / "contract sent" stay on the company card and never reach her
  //    inbox, especially on a mass-mailing day.
  //  * a str body given to message_post is escaped by Odoo 17+, which is what
  //    made notes show raw <p>/<b> tags. Writing the field directly keeps the
  //    HTML verbatim, so no post-then-patch dance is needed.
  const subtypeId = await odooNoteSubtypeId();
  if (subtypeId === null) return null;                 // creds not configured

  let attIds = [];
  let viewLink = "";
  if (attachment && attachment.b64) {
    try {
      const attId = await odooExec("ir.attachment", "create", [{
        name: attachment.name,
        datas: attachment.b64,
        res_model: "res.partner",
        res_id: Number(partnerId),
        mimetype: attachment.mimetype || "application/pdf",
      }]);
      if (attId) {
        attIds = [attId];
        const base = String(process.env.ODOO_URL || "").replace(/\/+$/, "");
        const label = attachment.label || "Belgeyi Görüntüle";

        // Unfold the document IN PLACE, the same way the e-mail note does.
        // Pages are rendered to PNG and uploaded, because the sanitiser keeps
        // <img> but strips <iframe>/<embed>/<object>.
        let pagesHtml = "";
        if (attachment.mimetype === "application/pdf" && attachment.b64) {
          const pages = renderPdfPagesToPng(Buffer.from(attachment.b64, "base64"), 5);
          for (let i = 0; i < pages.length; i++) {
            const pid = await odooExec("ir.attachment", "create", [{
              name: `${attachment.name.replace(/\.pdf$/i, "")}_sayfa${i + 1}.png`,
              datas: pages[i],
              res_model: "res.partner",
              res_id: Number(partnerId),
              mimetype: "image/png",
            }]);
            if (pid) {
              pagesHtml += `<img src="${base}/web/content/${pid}" width="700" ` +
                `style="max-width:100%;margin-bottom:8px;border:1px solid #ddd;"/>`;
            }
          }
        }

        const btn = "cursor:pointer;font-weight:600;color:#714B67;padding:4px 0;";
        if (pagesHtml) {
          viewLink =
            `<details><summary style="${btn}">\u{1F4C4} ${label}</summary>` +
            `<div style="background-color:#ffffff;padding:10px;">${pagesHtml}` +
            `<div style="margin-top:6px;"><a href="${base}/web/content/${attId}?download=true">` +
            `⬇ ${attachment.name}</a></div></div></details>`;
        } else {
          // no preview possible (docx, or pdftoppm unavailable) — plain link
          viewLink =
            `<div style="margin-top:8px;">` +
            `<a href="${base}/web/content/${attId}?download=false" ` +
            `style="display:inline-block;padding:5px 12px;background:#714B67;` +
            `color:#ffffff;border-radius:4px;text-decoration:none;` +
            `font-weight:600;font-size:12px;">\u{1F4C4} ${label}</a></div>`;
        }
      }
    } catch (e) {
      console.warn("[odoo chatter] attachment failed:", e.message);
    }
  }

  const vals = {
    model: "res.partner",
    res_id: Number(partnerId),
    body: html + viewLink,
    message_type: "comment",
  };
  if (subtypeId) vals.subtype_id = subtypeId;
  // author_id decides who Odoo lets delete the note later
  if (authorPartnerId) vals.author_id = Number(authorPartnerId);
  if (attIds.length) vals.attachment_ids = [[6, 0, attIds]];
  return await odooExec("mail.message", "create", [vals]);
}

async function notifyOdooChatter(companyName, userName, kindLabel, partnerId = null, attachment = null, actorEmail = null) {
  try {
    let targetId = Number(partnerId) || null; // exact match from the ERP Search picker, if any
    const name = (companyName || "").trim();
    if (!targetId) {
      if (!name) return;
      const found = await findOdooPartner({ name });
      if (found.disabled) return;                       // creds not configured
      if (!found.ids.length) { console.log(`[odoo chatter] no partner match for "${name}"`); return; }
      targetId = found.ids[0];
      if (found.matchedBy.startsWith("core")) {
        console.log(`[odoo chatter] matched "${name}" via ${found.matchedBy}`);
      }
    }
    const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const body = `<p>📄 <b>${esc(userName || "Bir kullanıcı")}</b> bir ${esc(kindLabel)} oluşturdu.</p>`;
    const authorId = await odooAuthorPartnerId(actorEmail, userName);
    const posted = await odooPostHtmlNote(targetId, body, attachment, authorId);
    if (posted === null) return; // creds not configured
    console.log(`[odoo chatter] posted "${kindLabel}" note to partner #${targetId} (${name || "id " + targetId})`);
  } catch (e) { console.warn("[odoo chatter]", e.message); }
}

// ── Daily prep summary → Odoo config param (for the 18:30 pipeline report) ──
// Proposals (price_quotes) & contracts live here, not in Odoo. On every
// generation we recompute *today's* per-officer counts from SQLite (the source
// of truth) and stash them in Odoo param `x_erp_daily_prep`, so whenever the
// report action fires it reads an up-to-date snapshot. Turkey is UTC+3 with no
// DST, so today-TR = date(created_at, '+3 hours'). Format is line-based (no JSON)
// so Odoo's server-action sandbox can parse it: first line = date, then
// "P\t<name>\t<count>" for proposals and "C\t<name>\t<count>" for contracts.
function computeDailyPrep(dateStr) {
  const q = (table) => db.prepare(
    `SELECT COALESCE(NULLIF(TRIM(created_by_name),''),'—') AS name, COUNT(*) AS n
       FROM ${table}
      WHERE date(datetime(created_at, '+3 hours')) = ?
      GROUP BY name ORDER BY n DESC, name`).all(dateStr);
  return { proposals: q("price_quotes"), contracts: q("contracts") };
}
function serializeDailyPrep(dateStr, prep) {
  const lines = [dateStr];
  for (const r of prep.proposals) lines.push(`P\t${r.name}\t${r.n}`);
  for (const r of prep.contracts) lines.push(`C\t${r.name}\t${r.n}`);
  return lines.join("\n");
}
async function pushDailyPrepToOdoo() {
  try {
    const dateStr = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10); // today in TR
    const prep = computeDailyPrep(dateStr);
    const value = serializeDailyPrep(dateStr, prep);
    const r = await odooExec("ir.config_parameter", "set_param", ["x_erp_daily_prep", value]);
    if (r === null) return null; // creds not configured
    console.log(`[daily-prep] pushed ${dateStr}: ${prep.proposals.length} proposer(s), ${prep.contracts.length} contractor(s)`);
    return { dateStr, prep };
  } catch (e) { console.warn("[daily-prep]", e.message); return null; }
}

// Remove default seeded templates
db.prepare(`DELETE FROM email_templates WHERE label IN ('İlgileniyoruz ✓','Sektör Dışı ✗','İlgilenmiyoruz ✗','Hibe Duyurusu 📢')`).run();


// Seed default admin on first run
const count = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
if (count === 0) {
  const hash = bcrypt.hashSync("admin123", 10);
  db.prepare(
    "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)"
  ).run("Moez Cherni", "moez.cherni@sunandsun.com.tr", hash, "admin");
  console.log(
    "\n✓ Default admin seeded:\n  Email:    moez.cherni@sunandsun.com.tr\n  Password: admin123\n  (Change this after first login)\n"
  );
}

// ── MIDDLEWARE ────────────────────────────────────────────────────
function authenticate(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer "))
    return res.status(401).json({ error: "Unauthorized" });
  try {
    req.user = jwt.verify(auth.slice(7), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin")
    return res.status(403).json({ error: "Admin access required" });
  next();
}

// Excel Tools -> Excel Generator (admin only, reads Odoo, see excel_gen.js)
registerExcelGen(app, { authenticate, requireAdmin, odooExec, dataDir: __dirname });

// ── ROUTES ────────────────────────────────────────────────────────

// POST /auth/login
app.post("/auth/login", (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password)
    return res.status(400).json({ error: "Email and password are required" });

  const user = db
    .prepare("SELECT * FROM users WHERE email = ?")
    .get(email.trim());
  if (!user || !bcrypt.compareSync(password, user.password_hash))
    return res.status(401).json({ error: "Invalid email or password" });

  db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(
    user.id
  );

  const token = jwt.sign(
    { id: user.id, name: user.name, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: "8h" }
  );

  res.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
  });
});

// POST /auth/sso — exchange an Odoo-signed hand-off token for an ERP session.
// The token is a short-lived HS256 JWT signed with SSO_SECRET (shared with the
// Odoo sunandsun_ui module). We match its email to a local account and issue a
// normal ERP token. Unknown emails are auto-provisioned as standard users.
app.post("/auth/sso", (req, res) => {
  if (!SSO_SECRET)
    return res.status(503).json({ error: "SSO not configured" });
  const { token } = req.body || {};
  if (!token) return res.status(400).json({ error: "Missing token" });

  let payload;
  try {
    payload = jwt.verify(token, SSO_SECRET, { algorithms: ["HS256"] });
  } catch {
    return res.status(401).json({ error: "Invalid or expired SSO token" });
  }

  const email = (payload.email || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "Token has no email" });

  let user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!user) {
    // First-time SSO for a known Odoo user we haven't provisioned yet.
    const hash = bcrypt.hashSync(randomBytes(24).toString("hex"), 10);
    const result = db
      .prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)")
      .run((payload.name || email).trim(), email, hash, "user");
    user = db.prepare("SELECT * FROM users WHERE id = ?").get(result.lastInsertRowid);
  }

  db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(user.id);

  const appToken = jwt.sign(
    { id: user.id, name: user.name, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: "8h" }
  );
  res.json({
    token: appToken,
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
  });
});

// GET /auth/me — verify stored token
app.get("/auth/me", authenticate, (req, res) => {
  const user = db
    .prepare("SELECT id, name, email, role FROM users WHERE id = ?")
    .get(req.user.id);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ user });
});

// GET /auth/users — list all (admin)
app.get("/auth/users", authenticate, requireAdmin, (req, res) => {
  const users = db
    .prepare(
      "SELECT id, name, email, role, created_at, last_login FROM users ORDER BY created_at DESC"
    )
    .all();
  res.json(users);
});

// POST /auth/users — create user (admin)
app.post("/auth/users", authenticate, requireAdmin, (req, res) => {
  const { name, email, password, role } = req.body || {};
  if (!name || !email || !password)
    return res
      .status(400)
      .json({ error: "Name, email and password are required" });

  try {
    const hash = bcrypt.hashSync(password, 10);
    const result = db
      .prepare(
        "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)"
      )
      .run(
        name.trim(),
        email.trim().toLowerCase(),
        hash,
        role === "admin" ? "admin" : "user"
      );
    res
      .status(201)
      .json({ id: result.lastInsertRowid, name, email, role: role || "user" });
  } catch (e) {
    if (e.code === "SQLITE_CONSTRAINT_UNIQUE")
      return res.status(409).json({ error: "Email already exists" });
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /auth/users/:id — delete user (admin, not self)
app.delete("/auth/users/:id", authenticate, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  if (id === req.user.id)
    return res.status(400).json({ error: "Cannot delete your own account" });
  try {
    db.prepare("DELETE FROM email_campaigns WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM users WHERE id = ?").run(id);
    res.json({ success: true });
  } catch (e) {
    console.error("[delete user]", e);
    res.status(500).json({ error: e.message });
  }
});

// PUT /auth/users/:id/password — change password (admin or self)
app.put("/auth/users/:id/password", authenticate, (req, res) => {
  const id = parseInt(req.params.id);
  if (req.user.role !== "admin" && req.user.id !== id)
    return res.status(403).json({ error: "Forbidden" });
  const { password } = req.body || {};
  if (!password || password.length < 6)
    return res
      .status(400)
      .json({ error: "Password must be at least 6 characters" });
  const hash = bcrypt.hashSync(password, 10);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, id);
  res.json({ success: true });
});

// ── EMAIL SIGNATURE ───────────────────────────────────────────────
const _logoSrc = "https://www.sunandsun.com.tr/wp-content/uploads/2024/06/SunSun-Opak-Logo.png";
const _igSrc   = "https://www.sunandsun.com.tr/wp-content/uploads/2026/04/instagram.png";
const _liSrc   = "https://www.sunandsun.com.tr/wp-content/uploads/2026/04/linkedin.png";
const _gifSrc  = "https://www.sunandsun.com.tr/wp-content/uploads/2026/04/unnamed.gif";

const SIGNATORIES = {
  merve:  { name: "Merve Çöloğlu",  title: "Müşteri İletişim Sorumlusu",               phone: "541 634 9576",    tel: "+905416349576", email: "merve.cologlu@sundanismanlik.net" },
  sura:   { name: "Şura Kurtoğlu",  title: "Müşteri İletişim Sorumlusu",               phone: "0 543 459 71 57", tel: "+905434597157", email: "sura.kurtoglu@sundanismanlik.net" },
  ahmet:  { name: "Ahmet Sungur",   title: "Genel Müdür",                              phone: "0 533 506 32 32", tel: "+905335063232", email: "ahmet.sungur@sundanismanlik.net" },
  esra:   { name: "Esra Serin",     title: "İdari İşler Koordinatörü",                 phone: "0 505 039 47 67", tel: "+905050394767", email: "esra.serin@sundanismanlik.net" },
  melek:  { name: "Melek Çıtak",    title: "Proje Geliştirme ve Yürütme Koordinatörü", phone: "0532 778 50 31",  tel: "+905327785031", email: "melek.citak@sundanismanlik.net" },
};

function buildSignature(key) {
  const s = SIGNATORIES[key] || SIGNATORIES.merve;
  return `
<br><br>
<div style="font-family:Arial,sans-serif;color:#333;font-size:13px;width:680px;">

  <!-- Contact card -->
  <table cellpadding="0" cellspacing="0" border="0" width="680" style="margin-bottom:12px;">
    <tr>
      <td width="120" style="padding-right:20px;vertical-align:middle;">
        <a href="https://www.sunandsun.com.tr/" target="_blank">
          <img src="${_logoSrc}" alt="Sun &amp; Sun" width="110" style="display:block;" />
        </a>
      </td>
      <td style="vertical-align:top;border-left:2px solid #ddd;padding-left:20px;">
        <div style="font-weight:bold;font-size:16px;color:#c0392b;margin-bottom:3px;">${s.name}</div>
        <div style="color:#555;font-size:13px;padding-bottom:8px;border-bottom:1px solid #ddd;margin-bottom:8px;">${s.title}</div>
        <div style="margin-bottom:5px;font-size:13px;">&#128222;&nbsp;<a href="tel:${s.tel}" style="color:#333;text-decoration:none;">${s.phone}</a></div>
        <div style="margin-bottom:12px;font-size:13px;">&#127760;&nbsp;<a href="https://www.sunandsun.com.tr/" style="color:#0A3E62;text-decoration:none;">www.sunandsun.com.tr</a></div>
        <div>
          <a href="https://www.instagram.com/sunandsuninternational/" target="_blank" style="display:inline-block;margin-right:8px;text-decoration:none;">
            <img src="${_igSrc}" alt="Instagram" width="40" height="40" style="display:block;border-radius:8px;" />
          </a>
          <a href="https://www.linkedin.com/company/sun-and-sun-consulting/" target="_blank" style="display:inline-block;text-decoration:none;">
            <img src="${_liSrc}" alt="LinkedIn" width="40" height="40" style="display:block;border-radius:6px;" />
          </a>
        </div>
      </td>
    </tr>
  </table>

  <!-- Banner GIF -->
  <div style="margin-bottom:14px;">
    <a href="https://www.sunandsun.com.tr/" target="_blank" style="display:block;">
      <img src="${_gifSrc}" alt="Sun &amp; Sun" width="680" style="display:block;border:none;" />
    </a>
  </div>

  <!-- Office locations -->
  <table cellpadding="0" cellspacing="0" border="0" width="680" style="margin-bottom:12px;font-size:12px;">
    <tr>
      <td style="vertical-align:top;width:25%;padding-right:10px;">
        <div style="font-weight:bold;text-decoration:underline;margin-bottom:4px;">Ankara</div>
        <div style="color:#555;line-height:1.5;">&#128205;&nbsp;Aşağı Öveçler Mah.<br>1324. Cad. No:37/4<br>Çankaya/Ankara</div>
        <div style="color:#555;margin-top:4px;">&#128222;&nbsp;0 312 922 09 51</div>
      </td>
      <td style="vertical-align:top;width:25%;padding-right:10px;">
        <div style="font-weight:bold;text-decoration:underline;margin-bottom:4px;">Konya</div>
        <div style="color:#555;line-height:1.5;">&#128205;&nbsp;Büyükkayacık OSB<br>101. Cad. No: 4/302<br>Selçuklu Konya</div>
      </td>
      <td style="vertical-align:top;width:25%;padding-right:10px;">
        <div style="font-weight:bold;text-decoration:underline;margin-bottom:4px;">İzmir</div>
        <div style="color:#555;line-height:1.5;">&#128205;&nbsp;Kazım Dirik Mah.<br>296/2 No:33<br>Bornova/İzmir</div>
        <div style="color:#555;margin-top:4px;">&#128222;&nbsp;0 232 532 19 52</div>
      </td>
      <td style="vertical-align:top;width:25%;">
        <div style="font-weight:bold;text-decoration:underline;margin-bottom:4px;">Almanya</div>
        <div style="color:#555;line-height:1.5;">&#128205;&nbsp;Bahnhofstrasse<br>No:8 30159<br>Hannover</div>
      </td>
    </tr>
  </table>

  <!-- Legal -->
  <div style="font-size:11px;color:#888;border-top:1px solid #eee;padding-top:8px;line-height:1.6;width:680px;">
    <strong>YASAL UYARI</strong><br>
    Bu e-posta ve ilişkili dosyalar sadece alması amaçlanan şahsi veya tüzel kişiye özeldir. Eğer yetkili alıcı değilseniz içeriği açmanız, açıklamanız, kopyalamanız, yönlendirmeniz ve kullanmanız yasaktır ve bu e-postayı derhal silmeniz gerekmektedir. Veri sorumluları olarak Sun Proje Tercüme Danışmanlık Eğitim İthalat İhracat ve Sanayi Ticaret Limited Şirketi ve Sun ve Sun Danışmanlık Bilişim Sanayi ve Ticaret Anonim Şirketi (Hepsi birlikte bundan sonra "SUN DANIŞMANLIK" veya "Veri Sorumlusu" olarak anılacaktır.), bu mesajın içerdiği bilgilerin mutlak doğruluğu veya eksiksiz olduğu konusunda herhangi bir garanti vermez. Bu nedenle bu bilgilerin kullanımı ile ilgili kayıplardan sorumlu tutulamaz. Bu mesajın içeriğiyle ilgili sorumluluk yalnızca gönderen kişiye aittir ve bu içerik veri sorumlusunun görüşlerini yansıtmayabilir. Bu e-posta bilinen bilgisayar virüslerine karşı taranmıştır. 6698 sayılı Kişisel Verilerin Korunması Kanunu kapsamında Veri Sorumlusu sıfatıyla, e-posta ortamında toplanan kişisel verilerinizi internet sitemizde bulunan kişisel verilerin işlenmesine ilişkin aydınlatma metninde belirtilen amaçlara uygun olarak işlemekte ve saklamaktayız. Kişisel Verilerle ilgili bilgilendirmeyi <a href="https://www.sundanismanlik.net" style="color:#0A3E62;">www.sundanismanlik.net</a> adresinden okuyabilirsiniz.
    <br><br>
    <strong>DISCLAIMER</strong><br>
    This e-mail and related files are the private property of the sender, the personal and the legal entities to whom they were intended to be sent. If you are not an authorized recipient of this e-mail, it is forbidden to open, copy, forward or use it and it is required that you should delete this e-mail immediately. As data controllers, Sun Proje Tercüme Danışmanlık Eğitim İthalat İhracat ve Sanayi Ticaret Limited Şirketi and Sun ve Sun Danışmanlık Bilişim Sanayi ve Ticaret Anonim Şirketi (Hereinafter collectively referred to as "SUN DANIŞMANLIK" or "Data Controller".) do not guarantee absolutely the correctness and completeness of the information within this e-mail. Therefore, it cannot be held responsible for losses related to the use of this information. The sole responsibility will belong to the person who sends it, and the contents herein might not be reflecting the opinions of Data Controller. This e-mail has been scanned for all known computer viruses. As Data Controller in accordance with Law No. 6698 (Personal Data Protection Law), We process and store your personal data collected in the e-mail environment in accordance with the purposes specified in the privacy notice regarding the processing of personal data on our website. You can read the personal data privacy notice via <a href="https://www.sundanismanlik.net" style="color:#0A3E62;">www.sundanismanlik.net</a>.
  </div>
</div>`;
}

// POST /email/send — send bulk email via SendGrid (admin)
// recipients may include per-recipient htmlBody for personalization
app.post("/email/send", authenticate, async (req, res) => {
  const { apiKey, fromEmail, fromName, subject, htmlBody, body, recipients, attachments, signatureKey } = req.body || {};
  if (!apiKey) return res.status(400).json({ error: "SendGrid API key is required" });
  const defaultBody = htmlBody || body || "";
  if (!fromEmail || !subject || !defaultBody) return res.status(400).json({ error: "fromEmail, subject and body are required" });
  if (!Array.isArray(recipients) || recipients.length === 0) return res.status(400).json({ error: "No recipients provided" });

  // Admin can send on behalf of a signatory — override from address if signatory has an email
  const signatory = SIGNATORIES[signatureKey];
  const effectiveFromEmail = (req.user.role === "admin" && signatory?.email) ? signatory.email : fromEmail;
  const effectiveFromName  = (req.user.role === "admin" && signatory?.email) ? signatory.name  : (fromName || "Sun & Sun");

  console.log(`📧 /email/send — ${recipients.length} recipients, from: ${effectiveFromEmail}, subject: "${subject}"`);
  recipients.forEach((r, i) => console.log(`  [${i}] email=${r.email} name=${r.name} hasBody=${!!r.htmlBody}`));

  const CHUNK = 1000;
  let totalSent = 0;
  let totalFailed = 0;
  const errors = [];
  const sentEmails = [];

  // Group recipients by their individual body (for personalization); fall back to defaultBody
  const groups = new Map();
  for (const r of recipients) {
    const key = r.htmlBody || defaultBody;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  // Create campaign record first to get campaign_id
  const campaignRow = db.prepare(
    "INSERT INTO email_campaigns (user_id, subject, recipients, sent, failed, source) VALUES (?, ?, ?, 0, 0, ?)"
  ).run(req.user.id, subject, recipients.length, req.body.source || "erp");
  const campaignId = campaignRow.lastInsertRowid;

  const insertSend = db.prepare(
    "INSERT INTO email_sends (campaign_id, recipient_email, recipient_name, subject, status, signature_key) VALUES (?, ?, ?, ?, ?, ?)"
  );

  for (const [groupBody, groupRecipients] of groups) {
    for (let i = 0; i < groupRecipients.length; i += CHUNK) {
      const chunk = groupRecipients.slice(i, i + CHUNK);
      const payload = {
        personalizations: chunk.map((r) => ({ to: [{ email: r.email, name: r.name || "" }] })),
        from: { email: effectiveFromEmail, name: effectiveFromName },
        subject,
        content: [{ type: "text/html", value: `<div style="font-family:Arial,sans-serif;font-size:13px;line-height:1.7;color:#222;">${groupBody}</div>${buildSignature(signatureKey)}` }],
        ...(Array.isArray(attachments) && attachments.length > 0 ? {
          attachments: attachments.map(a => ({ content: a.content, filename: a.name, type: a.type || "application/octet-stream", disposition: "attachment" }))
        } : {}),
      };
      try {
        const sgRes = await fetch("https://api.sendgrid.com/v3/mail/send", {
          method: "POST",
          headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        console.log(`  SendGrid status: ${sgRes.status} for ${chunk.length} recipients`);
        const chunkOk = sgRes.ok || sgRes.status === 202;
        if (chunkOk) {
          totalSent += chunk.length;
          for (const r of chunk) sentEmails.push(r.email);
        } else {
          const errBody = await sgRes.json().catch(() => ({}));
          console.log(`  SendGrid error:`, JSON.stringify(errBody));
          totalFailed += chunk.length;
          errors.push(errBody?.errors?.[0]?.message || `HTTP ${sgRes.status}`);
        }
        const status = chunkOk ? "sent" : "failed";
        const logInserts = db.transaction(() => {
          for (const r of chunk) insertSend.run(campaignId, r.email, r.name || "", subject, status, signatureKey || "merve");
        });
        logInserts();
      } catch (e) {
        totalFailed += chunk.length;
        errors.push(e.message);
        const logFailed = db.transaction(() => {
          for (const r of chunk) insertSend.run(campaignId, r.email, r.name || "", subject, "failed", signatureKey || "merve");
        });
        logFailed();
      }
    }
  }

  // Update campaign totals
  db.prepare("UPDATE email_campaigns SET sent=?, failed=? WHERE id=?").run(totalSent, totalFailed, campaignId);

  res.json({ sent: totalSent, failed: totalFailed, errors, campaignId, sentEmails });
});

// GET /email/sends — filterable individual send log
app.get("/email/sends", authenticate, (req, res) => {
  const { search, date_from, date_to, status, subject, limit = 200, offset = 0 } = req.query;
  let where = [];
  const params = [];
  if (search)    { where.push("(recipient_email LIKE ? OR recipient_name LIKE ?)"); params.push(`%${search}%`, `%${search}%`); }
  if (date_from) { where.push("sent_at >= ?"); params.push(date_from); }
  if (date_to)   { where.push("sent_at <= ?"); params.push(date_to + " 23:59:59"); }
  if (status)    { where.push("status = ?"); params.push(status); }
  if (subject)   { where.push("subject LIKE ?"); params.push(`%${subject}%`); }
  const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT * FROM email_sends ${whereClause} ORDER BY sent_at DESC LIMIT ? OFFSET ?`).all(...params, parseInt(limit), parseInt(offset));
  const total = db.prepare(`SELECT COUNT(*) AS n FROM email_sends ${whereClause}`).get(...params).n;
  res.json({ rows, total });
});

// ── ML SERVICE PROXY ─────────────────────────────────────────────
const ML_URL = "http://localhost:8000";

async function mlProxy(req, res, path) {
  try {
    const r = await fetch(`${ML_URL}${path}`, {
      method: req.method,
      headers: { "Content-Type": "application/json" },
      body: req.method !== "GET" ? JSON.stringify(req.body) : undefined,
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch {
    res.status(503).json({ error: "ML service is not running. Start it with: cd ml_service && python app.py" });
  }
}

app.post("/ml/classify", authenticate, (req, res) => mlProxy(req, res, "/classify"));
app.post("/ml/label",    authenticate, (req, res) => mlProxy(req, res, "/label"));
app.post("/ml/train",    authenticate, requireAdmin, (req, res) => mlProxy(req, res, "/train"));
app.get("/ml/status",    authenticate, (req, res) => mlProxy(req, res, "/status"));

// ── EMAIL TEMPLATES ───────────────────────────────────────────────

// GET /email/templates — any authenticated user (or external CRM)
app.get("/email/templates", authenticate, (req, res) => {
  const rows = db.prepare("SELECT * FROM email_templates ORDER BY id ASC").all();
  res.json(rows);
});

// POST /email/templates — admin only
app.post("/email/templates", authenticate, requireAdmin, (req, res) => {
  const { label, color, subject, body } = req.body || {};
  if (!label?.trim() || !subject?.trim())
    return res.status(400).json({ error: "label and subject are required" });
  const result = db.prepare(
    "INSERT INTO email_templates (label, color, subject, body) VALUES (?, ?, ?, ?)"
  ).run(label.trim(), color || "#088FC4", subject.trim(), body || "");
  const row = db.prepare("SELECT * FROM email_templates WHERE id = ?").get(result.lastInsertRowid);
  res.status(201).json(row);
});

// PUT /email/templates/:id — admin only
app.put("/email/templates/:id", authenticate, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const { label, color, subject, body } = req.body || {};
  if (!label?.trim() || !subject?.trim())
    return res.status(400).json({ error: "label and subject are required" });
  db.prepare(
    "UPDATE email_templates SET label=?, color=?, subject=?, body=?, updated_at=datetime('now') WHERE id=?"
  ).run(label.trim(), color || "#088FC4", subject.trim(), body || "", id);
  const row = db.prepare("SELECT * FROM email_templates WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "Template not found" });
  res.json(row);
});

// DELETE /email/templates/:id — admin only
app.delete("/email/templates/:id", authenticate, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  db.prepare("DELETE FROM email_templates WHERE id = ?").run(id);
  res.json({ success: true });
});

// ── EMAIL CAMPAIGNS ──────────────────────────────────────────────────────────

app.get("/email/campaigns", authenticate, (req, res) => {
  const rows = db.prepare(
    "SELECT ec.*, u.name as user_name, u.email as user_email FROM email_campaigns ec JOIN users u ON ec.user_id = u.id WHERE ec.user_id = ? ORDER BY ec.sent_at DESC LIMIT 50"
  ).all(req.user.id);
  res.json(rows);
});

app.post("/email/campaigns", authenticate, (req, res) => {
  const { subject, recipients, sent, failed, source } = req.body || {};
  const result = db.prepare(
    "INSERT INTO email_campaigns (user_id, subject, recipients, sent, failed, source) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(req.user.id, subject || "", recipients || 0, sent || 0, failed || 0, source || "monday");
  res.json({ id: result.lastInsertRowid });
});

// POST /email/verify-domains — check MX records to confirm email domains exist
app.post("/email/verify-domains", authenticate, async (req, res) => {
  const { emails } = req.body || {};
  if (!Array.isArray(emails) || emails.length === 0) return res.json({});
  const dns = await import("dns/promises");
  const results = await Promise.all(
    emails.map(async (email) => {
      try {
        const domain = (email || "").split("@")[1];
        if (!domain) return [email, false];
        const records = await dns.resolveMx(domain);
        return [email, records.length > 0];
      } catch {
        return [email, false];
      }
    })
  );
  res.json(Object.fromEntries(results));
});

// POST /email/webhook — SendGrid event webhook (no auth, called by SendGrid)
app.post("/email/webhook", (req, res) => {
  const events = Array.isArray(req.body) ? req.body : [];
  const insert = db.prepare(
    "INSERT OR REPLACE INTO bounced_emails (email, event, reason, bounced_at) VALUES (?, ?, ?, datetime('now'))"
  );
  const bad = ["bounce", "dropped", "spamreport", "unsubscribe"];
  for (const ev of events) {
    if (bad.includes(ev.event) && ev.email) {
      insert.run(ev.email.toLowerCase(), ev.event, ev.reason || null);
    }
  }
  res.sendStatus(200);
});

// GET /email/bounces — return all bounced/bad emails
app.get("/email/bounces", authenticate, (req, res) => {
  const rows = db.prepare("SELECT email, event, reason, bounced_at FROM bounced_emails ORDER BY bounced_at DESC").all();
  res.json(rows);
});

// POST /email/bounces/sync — pull bounces/invalids/spam from SendGrid and store locally
app.post("/email/bounces/sync", authenticate, async (req, res) => {
  const { apiKey } = req.body || {};
  if (!apiKey) return res.status(400).json({ error: "SendGrid API key is required" });

  const endpoints = [
    { url: "https://api.sendgrid.com/v3/suppression/bounces", event: "bounce" },
    { url: "https://api.sendgrid.com/v3/suppression/invalid_emails", event: "invalid" },
    { url: "https://api.sendgrid.com/v3/suppression/spam_reports", event: "spamreport" },
  ];

  const insert = db.prepare(
    "INSERT OR REPLACE INTO bounced_emails (email, event, reason, bounced_at) VALUES (?, ?, ?, datetime('now'))"
  );
  let synced = 0;

  for (const { url, event } of endpoints) {
    try {
      const r = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
      if (!r.ok) continue;
      const data = await r.json();
      if (Array.isArray(data)) {
        for (const item of data) {
          if (item.email) {
            insert.run(item.email.toLowerCase(), event, item.reason || null);
            synced++;
          }
        }
      }
    } catch {}
  }

  const rows = db.prepare(
    "SELECT email, event, reason, bounced_at FROM bounced_emails ORDER BY bounced_at DESC"
  ).all();
  res.json({ synced, bounces: rows });
});

// ── MONDAY.COM ───────────────────────────────────────────────────────────────

// POST /monday/board — fetch ALL items from a Monday.com board (paginated)
app.post("/monday/board", authenticate, async (req, res) => {
  const { apiKey, boardId } = req.body || {};
  if (!apiKey || !boardId) return res.status(400).json({ error: "apiKey and boardId are required" });

  const headers = { "Content-Type": "application/json", "Authorization": apiKey, "API-Version": "2024-01" };
  const boardInt = parseInt(boardId);

  const firstQuery = `query {
    boards(ids: [${boardInt}]) {
      name
      columns { id title type settings_str }
      items_page(limit: 500) {
        cursor
        items {
          id name
          column_values { id text value column { title type } }
        }
      }
    }
    tags { id name color }
  }`;

  try {
    const firstRes = await fetch("https://api.monday.com/v2", { method: "POST", headers, body: JSON.stringify({ query: firstQuery }) });
    const firstData = await firstRes.json();
    const board = firstData?.data?.boards?.[0];
    if (!board) return res.json(firstData);

    const allItems = [...board.items_page.items];
    let cursor = board.items_page.cursor;

    while (cursor) {
      const nextQuery = `query { next_items_page(limit: 500, cursor: "${cursor}") { cursor items { id name column_values { id text value column { title type } } } } }`;
      const nextRes = await fetch("https://api.monday.com/v2", { method: "POST", headers, body: JSON.stringify({ query: nextQuery }) });
      const nextData = await nextRes.json();
      const page = nextData?.data?.next_items_page;
      if (!page) break;
      allItems.push(...page.items);
      cursor = page.cursor;
    }

    console.log(`[monday/board] fetched ${allItems.length} items total for board ${boardId}`);
    res.json({ data: { boards: [{ ...board, items_page: { items: allItems } }], tags: firstData.data?.tags || [] } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /monday/add-updates — post activity notes to Monday items after email send
app.post("/monday/add-updates", authenticate, async (req, res) => {
  const { apiKey, updates } = req.body || {};
  if (!apiKey || !Array.isArray(updates) || updates.length === 0)
    return res.status(400).json({ error: "apiKey and updates array required" });

  const mutation = `mutation CreateUpdate($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }`;
  const results = [];
  for (const { itemId, body } of updates) {
    try {
      const r = await fetch("https://api.monday.com/v2", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": apiKey, "API-Version": "2024-01" },
        body: JSON.stringify({ query: mutation, variables: { itemId: String(itemId), body } }),
      });
      const data = await r.json();
      console.log(`Monday update item ${itemId}:`, JSON.stringify(data));
      results.push({ itemId, ok: !data.errors, error: data.errors?.[0]?.message });
    } catch (e) {
      results.push({ itemId, ok: false, error: e.message });
    }
  }
  res.json({ results });
});

// POST /monday/delete-items — delete items from a Monday.com board
app.post("/monday/delete-items", authenticate, async (req, res) => {
  const { apiKey, itemIds } = req.body || {};
  if (!apiKey || !Array.isArray(itemIds) || itemIds.length === 0)
    return res.status(400).json({ error: "apiKey and itemIds are required" });

  const mutation = `mutation DeleteItem($itemId: ID!) { delete_item(item_id: $itemId) { id } }`;
  const results = [];
  for (const itemId of itemIds) {
    try {
      const r = await fetch("https://api.monday.com/v2", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": apiKey, "API-Version": "2024-01" },
        body: JSON.stringify({ query: mutation, variables: { itemId: String(itemId) } }),
      });
      const data = await r.json();
      results.push({ itemId, ok: !data.errors });
    } catch (e) {
      results.push({ itemId, ok: false, error: e.message });
    }
  }
  res.json({ results });
});

// POST /monday/tags — fetch all existing tags from Monday account
app.post("/monday/tags", authenticate, async (req, res) => {
  const { apiKey } = req.body || {};
  if (!apiKey) return res.status(400).json({ error: "apiKey is required" });
  try {
    const query = `query { tags { id name color } }`;
    const r = await fetch("https://api.monday.com/v2", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": apiKey, "API-Version": "2024-01" },
      body: JSON.stringify({ query }),
    });
    const data = await r.json();
    if (data.errors) return res.status(400).json({ error: data.errors[0]?.message });
    res.json({ tags: data.data.tags || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /monday/update-columns — update mail Konuları and ortak mail tag columns
app.post("/monday/update-columns", authenticate, async (req, res) => {
  const { apiKey, boardId, updates } = req.body || {};
  if (!apiKey || !boardId || !Array.isArray(updates) || updates.length === 0)
    return res.status(400).json({ error: "apiKey, boardId, and updates are required" });

  const results = [];
  for (const { itemId, columnId, colType, value } of updates) {
    try {
      let inlineValue;
      if (value === "" || value === null) {
        inlineValue = '"{}"';
      } else if (colType === "tag") {
        inlineValue = JSON.stringify(JSON.stringify({ tag_ids: value }));
      } else {
        inlineValue = JSON.stringify(JSON.stringify({ text: String(value) }));
      }
      const mutation = `mutation { change_column_value(board_id: ${parseInt(boardId)}, item_id: ${parseInt(itemId)}, column_id: "${columnId}", value: ${inlineValue}) { id } }`;
      const r = await fetch("https://api.monday.com/v2", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": apiKey, "API-Version": "2024-01" },
        body: JSON.stringify({ query: mutation }),
      });
      const data = await r.json();
      console.log(`[update-columns] item=${itemId} col=${columnId} val=${JSON.stringify(value)} → monday:`, JSON.stringify(data));
      results.push({ itemId, columnId, ok: !data.errors, errors: data.errors });
    } catch (e) {
      results.push({ itemId, columnId, ok: false, error: e.message });
    }
  }
  res.json({ results });
});

// ══════════════════════════════════════════════════════════════════
// CONTRACT ROUTES
// ══════════════════════════════════════════════════════════════════

// GET /contracts/companies
app.get("/contracts/companies", authenticate, (req, res) => {
  const companies = db.prepare("SELECT * FROM contract_companies ORDER BY sort_order, id").all();
  const allIbans = db.prepare("SELECT * FROM company_ibans ORDER BY is_default DESC, id").all();
  res.json(companies.map(c => ({ ...c, ibans: allIbans.filter(i => i.company_id === c.id) })));
});

// GET /odoo/company-search?q=  — look up companies in Odoo by name so a quote/
// contract can auto-fill tax office, tax number and address (Esra's "Match"
// request). Returns { disabled:true } when Odoo creds aren't configured so the
// UI can hide the button gracefully.
app.get("/odoo/company-search", authenticate, async (req, res) => {
  const q = (req.query.q || "").toString().trim();
  if (!q) return res.json({ ok: true, results: [] });
  try {
    const ids = await odooExec("res.partner", "search",
      [[["is_company", "=", true], ["name", "ilike", q]]],
      { limit: 8, order: "name" });
    if (ids === null) return res.json({ ok: false, disabled: true, results: [] });
    if (!ids.length) return res.json({ ok: true, results: [] });
    const recs = await odooExec("res.partner", "read",
      [ids, ["id", "name", "vat", "x_tax_office", "street", "street2", "city", "phone", "email"]]);
    const results = (recs || []).map(r => {
      const address = ["street", "street2", "city"].map(k => r[k]).filter(v => v && v !== false).join(" ").trim();
      return {
        id: r.id,
        name: r.name || "",
        tax_no: r.vat && r.vat !== false ? r.vat : "",
        tax_office: r.x_tax_office && r.x_tax_office !== false ? r.x_tax_office : "",
        address,
        city: r.city && r.city !== false ? r.city : "",
        phone: r.phone && r.phone !== false ? r.phone : "",
        email: r.email && r.email !== false ? r.email : "",
        // Direct link to the contact card. Address + phone are often not enough
        // to tell two similar companies apart — Esra decides from the notes on
        // the card, so the picker needs a way to open it.
        url: process.env.ODOO_URL
          ? `${String(process.env.ODOO_URL).replace(/\/+$/, "")}/odoo/contacts/${r.id}` : "",
      };
    });
    res.json({ ok: true, results });
  } catch (e) {
    console.warn("[odoo company-search]", e.message);
    res.status(502).json({ ok: false, error: "Odoo lookup failed" });
  }
});

// POST /contracts/companies
app.post("/contracts/companies", authenticate, (req, res) => {
  const { name, short, tax_office, tax_no, address, iban } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: "Name required" });
  const maxOrder = db.prepare("SELECT MAX(sort_order) as m FROM contract_companies").get().m || 0;
  const r = db.prepare("INSERT INTO contract_companies (name,short,tax_office,tax_no,address,iban,sort_order) VALUES (?,?,?,?,?,?,?)").run(name.trim(), short||"", tax_office||"", tax_no||"", address||"", iban||"", maxOrder+1);
  res.json(db.prepare("SELECT * FROM contract_companies WHERE id=?").get(r.lastInsertRowid));
});

// PUT /contracts/companies/:id
app.put("/contracts/companies/:id", authenticate, (req, res) => {
  const { name, short, tax_office, tax_no, address } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: "Name required" });
  db.prepare("UPDATE contract_companies SET name=?,short=?,tax_office=?,tax_no=?,address=? WHERE id=?").run(name.trim(), short||"", tax_office||"", tax_no||"", address||"", req.params.id);
  const company = db.prepare("SELECT * FROM contract_companies WHERE id=?").get(req.params.id);
  const ibans = db.prepare("SELECT * FROM company_ibans WHERE company_id=? ORDER BY is_default DESC, id").all(req.params.id);
  res.json({ ...company, ibans });
});

// DELETE /contracts/companies/:id
app.delete("/contracts/companies/:id", authenticate, (req, res) => {
  db.prepare("DELETE FROM contract_companies WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// PUT /contracts/companies/:id/set-default (admin only)
app.put("/contracts/companies/:id/set-default", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  db.prepare("UPDATE contract_companies SET is_default=0").run();
  db.prepare("UPDATE contract_companies SET is_default=1 WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// POST /contracts/companies/:id/ibans (admin only)
app.post("/contracts/companies/:id/ibans", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const { iban, label } = req.body || {};
  if (!iban?.trim()) return res.status(400).json({ error: "IBAN required" });
  const hasDefault = db.prepare("SELECT COUNT(*) as n FROM company_ibans WHERE company_id=? AND is_default=1").get(req.params.id).n;
  const isDefault = hasDefault ? 0 : 1;
  const r = db.prepare("INSERT INTO company_ibans (company_id, label, iban, is_default) VALUES (?,?,?,?)").run(req.params.id, label||"", iban.trim(), isDefault);
  if (isDefault) db.prepare("UPDATE contract_companies SET iban=? WHERE id=?").run(iban.trim(), req.params.id);
  res.json(db.prepare("SELECT * FROM company_ibans WHERE id=?").get(r.lastInsertRowid));
});

// DELETE /contracts/companies/ibans/:ibanId (admin only)
app.delete("/contracts/companies/ibans/:ibanId", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const row = db.prepare("SELECT * FROM company_ibans WHERE id=?").get(req.params.ibanId);
  if (!row) return res.status(404).json({ error: "Not found" });
  db.prepare("DELETE FROM company_ibans WHERE id=?").run(req.params.ibanId);
  if (row.is_default) {
    const next = db.prepare("SELECT * FROM company_ibans WHERE company_id=? ORDER BY id LIMIT 1").get(row.company_id);
    if (next) {
      db.prepare("UPDATE company_ibans SET is_default=1 WHERE id=?").run(next.id);
      db.prepare("UPDATE contract_companies SET iban=? WHERE id=?").run(next.iban, row.company_id);
    } else {
      db.prepare("UPDATE contract_companies SET iban='' WHERE id=?").run(row.company_id);
    }
  }
  res.json({ ok: true });
});

// PUT /contracts/companies/ibans/:ibanId/set-default (admin only)
app.put("/contracts/companies/ibans/:ibanId/set-default", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const row = db.prepare("SELECT * FROM company_ibans WHERE id=?").get(req.params.ibanId);
  if (!row) return res.status(404).json({ error: "Not found" });
  db.prepare("UPDATE company_ibans SET is_default=0 WHERE company_id=?").run(row.company_id);
  db.prepare("UPDATE company_ibans SET is_default=1 WHERE id=?").run(req.params.ibanId);
  db.prepare("UPDATE contract_companies SET iban=? WHERE id=?").run(row.iban, row.company_id);
  res.json({ ok: true });
});

// ── ATTENDANCE TRACKER ──────────────────────────────────────────────

// GET /attendance/employees
app.get("/attendance/employees", authenticate, (_req, res) => {
  res.json(db.prepare("SELECT name FROM attendance_employees ORDER BY sort_order, id").all().map(r => r.name));
});

// PUT /attendance/employees — replace the whole employee list (names, in order)
app.put("/attendance/employees", authenticate, (req, res) => {
  const { names } = req.body || {};
  if (!Array.isArray(names)) return res.status(400).json({ error: "names array required" });
  const tx = db.transaction(list => {
    const old = {};
    db.prepare("SELECT name, start_date, end_date FROM attendance_employees").all().forEach(r => { old[r.name] = r; });
    db.prepare("DELETE FROM attendance_employees").run();
    const ins = db.prepare("INSERT INTO attendance_employees (name, sort_order, start_date, end_date) VALUES (?, ?, ?, ?)");
    list.forEach((name, i) => { if (name?.trim()) { const o = old[name.trim()] || {}; ins.run(name.trim(), i + 1, o.start_date || "", o.end_date || ""); } });
  });
  tx(names);
  res.json({ ok: true });
});

// GET /attendance/employee-dates — { [name]: { start, end } } (YYYY-MM-DD, empty = open)
app.get("/attendance/employee-dates", authenticate, (_req, res) => {
  const out = {};
  db.prepare("SELECT name, start_date, end_date FROM attendance_employees").all()
    .forEach(r => { out[r.name] = { start: r.start_date || "", end: r.end_date || "" }; });
  res.json(out);
});

// PUT /attendance/employee-dates/:name — set start / end (last working day) date; empty string clears it
app.put("/attendance/employee-dates/:name", authenticate, (req, res) => {
  const ok = v => v === "" || /^\d{4}-\d{2}-\d{2}$/.test(v);
  const { start = "", end = "" } = req.body || {};
  if (!ok(start) || !ok(end)) return res.status(400).json({ error: "dates must be YYYY-MM-DD" });
  db.prepare("UPDATE attendance_employees SET start_date = ?, end_date = ? WHERE name = ?").run(start, end, req.params.name);
  res.json({ ok: true });
});

// GET /attendance/records?year=&month=  (month is 1-12) — shaped as { [employee]: { [date]: entry } }
app.get("/attendance/records", authenticate, (req, res) => {
  const { year, month } = req.query;
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  const rows = db.prepare("SELECT * FROM attendance_records WHERE date LIKE ?").all(`${prefix}%`);
  const out = {};
  rows.forEach(r => {
    out[r.employee] = out[r.employee] || {};
    out[r.employee][r.date] = {
      in: r.check_in, out: r.check_out, type: r.type,
      leaveStart: r.leave_start, leaveEnd: r.leave_end, halfWith: r.half_with,
      lunchBreak: !!r.lunch_break,
    };
  });
  res.json(out);
});

// PUT /attendance/records/:employee/:date — upsert a single day entry
app.put("/attendance/records/:employee/:date", authenticate, (req, res) => {
  const { in: checkIn, out: checkOut, type, leaveStart, leaveEnd, halfWith, lunchBreak } = req.body || {};
  db.prepare(`
    INSERT INTO attendance_records (employee, date, check_in, check_out, type, leave_start, leave_end, half_with, lunch_break, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(employee, date) DO UPDATE SET
      check_in    = excluded.check_in,
      check_out   = excluded.check_out,
      type        = excluded.type,
      leave_start = excluded.leave_start,
      leave_end   = excluded.leave_end,
      half_with   = excluded.half_with,
      lunch_break = excluded.lunch_break,
      updated_at  = excluded.updated_at
  `).run(
    req.params.employee, req.params.date,
    checkIn ?? "", checkOut ?? "", type ?? "",
    leaveStart ?? "", leaveEnd ?? "", halfWith ?? "", lunchBreak ? 1 : 0
  );
  res.json({ ok: true });
  scheduleAttendanceOdooPush(req.params.employee, req.params.date);
});

// ── Attendance -> Odoo work entries ─────────────────────────────────────────
// Each tracker day becomes Odoo work entries (worked / holiday / half holiday / paid or unpaid leave); the mapping
// lives on the Odoo side (automation on model x_att_import). Only days inside the employee's start/end dates go.
function attendancePayload(rows) {
  const dates = {};
  db.prepare("SELECT name, start_date, end_date FROM attendance_employees").all().forEach(r => { dates[r.name] = r; });
  return rows.filter(r => { const d = dates[r.employee]; return d && (!d.start_date || d.start_date <= r.date) && (!d.end_date || d.end_date >= r.date); })
    .map(r => ({ name: r.employee, date: r.date, in: r.check_in, out: r.check_out, type: r.type,
                 leaveStart: r.leave_start, leaveEnd: r.leave_end, halfWith: r.half_with }));
}
async function pushAttendanceToOdoo(payload) {
  if (!payload.length) return { yazildi: 0, ayni: 0, atlandi_bordro: 0, bilinmeyen: [], surum_yok: 0 };
  const id = await odooExec("x_att_import", "create", [{ x_payload: JSON.stringify(payload) }]);
  if (id == null) throw new Error("Odoo connection is not configured on this server (.env)");
  const [row] = await odooExec("x_att_import", "read", [[id], ["x_result"]]);
  return JSON.parse(row.x_result);
}
// a day is pushed 30 s after the last edit, so typing "08:30" does not push "0", "08", "08:3"...
const _attPushTimers = new Map();
function scheduleAttendanceOdooPush(employee, date) {
  const key = employee + "|" + date;
  clearTimeout(_attPushTimers.get(key));
  _attPushTimers.set(key, setTimeout(async () => {
    _attPushTimers.delete(key);
    try {
      const rows = db.prepare("SELECT * FROM attendance_records WHERE employee = ? AND date = ?").all(employee, date);
      await pushAttendanceToOdoo(attendancePayload(rows));
    } catch (e) { console.error("[attendance->odoo]", employee, date, e.message); }
  }, 30000));
}
// POST /attendance/sync-odoo { year, month } — push a whole month (admin only); used to backfill past months
app.post("/attendance/sync-odoo", authenticate, async (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const { year, month } = req.body || {};
  if (!year || !month) return res.status(400).json({ error: "year and month required" });
  try {
    const rows = db.prepare("SELECT * FROM attendance_records WHERE date LIKE ?").all(`${year}-${String(month).padStart(2, "0")}%`);
    res.json(await pushAttendanceToOdoo(attendancePayload(rows)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Attendance monthly sheet (puantaj) ──────────────────────────────────────────────────────────
// I = paid leave (İ), U = unpaid leave (Üİ)
const ATT_SHEET_CODES = new Set(["", "M", "HT", "RT", "HRT", "I", "U", "R", "L"]);
// active Odoo employees + the company each one is insured under (hr.employee.x_sirket_id), cached 5 min
let _attOdooEmp = { at: 0, list: null };
async function attendanceOdooEmployees(force) {
  if (!force && _attOdooEmp.list && Date.now() - _attOdooEmp.at < 5 * 60 * 1000) return _attOdooEmp.list;
  let rows;
  try {
    // active people + archived people that have a departure date (they still belong to the months up to their last day)
    rows = await odooExec("hr.employee", "search_read", [["|", ["active", "=", true], ["departure_date", "!=", false]]], { fields: ["name", "x_sirket_id", "departure_date"], order: "name", context: { active_test: false } });
  } catch (e) {
    rows = await odooExec("hr.employee", "search_read", [[["active", "=", true]]], { fields: ["name"], order: "name" });
  }
  if (rows === null) return null;
  _attOdooEmp = { at: Date.now(), list: rows.map(r => ({
    key: "o:" + r.id, odoo_id: r.id, name: r.name,
    company_id: r.x_sirket_id ? r.x_sirket_id[0] : null, company: r.x_sirket_id ? r.x_sirket_id[1] : "", departure: r.departure_date || "" })) };
  return _attOdooEmp.list;
}
// the old tracker stores people under its own spelling ("Mohamed Ali Naguez" vs Odoo "Mohamed Ali"):
// exact match first, otherwise one name's words must all appear in the other's
function attendanceNameMatcher(employees) {
  const norm = s => String(s || "").replace(/İ/g, "i").replace(/I/g, "ı").toLocaleLowerCase("tr").replace(/\s+/g, " ").trim();
  const list = employees.map(e => ({ key: e.key, n: norm(e.name), w: norm(e.name).split(" ") }));
  const cache = {};
  return name => {
    if (name in cache) return cache[name];
    const n = norm(name), w = n.split(" ");
    let hit = list.find(e => e.n === n);
    if (!hit) {
      const cands = list.filter(e => e.w.every(x => w.includes(x)) || w.every(x => e.w.includes(x)));
      if (cands.length === 1) hit = cands[0];
    }
    return (cache[name] = hit ? hit.key : null);
  };
}
// GET /attendance/sheet?year=&month=  (month 1-12)
app.get("/attendance/sheet", authenticate, async (req, res) => {
  const year = parseInt(req.query.year, 10), month = parseInt(req.query.month, 10);
  if (!year || !month) return res.status(400).json({ error: "year and month required" });
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  let employees = null, odooError = "";
  try { employees = await attendanceOdooEmployees(req.query.refresh === "1"); } catch (e) { odooError = e.message; }
  const fromOdoo = !!employees;
  // synced with the Odoo employee card: someone who left (Departure date) is listed up to and including the month they left, not after
  if (employees) employees = employees.filter(e => !e.departure || e.departure >= `${prefix}-01`);
  if (!employees) employees = db.prepare("SELECT name FROM attendance_employees ORDER BY sort_order, id").all()
    .map(r => ({ key: "n:" + r.name, odoo_id: null, name: r.name, company_id: null, company: "" }));
  const cells = {};
  db.prepare("SELECT emp_key, date, code, multinet, travel, worked FROM attendance_sheet WHERE date LIKE ?").all(prefix + "%")
    .forEach(r => { (cells[r.emp_key] = cells[r.emp_key] || {})[r.date] = { code: r.code || "", multinet: r.multinet, travel: r.travel, worked: r.worked }; });
  // full-day leave / holiday already entered in the old tracker -> suggested automatic code (İ / RT)
  const legacy = {};
  const hourly = {};   // check-in / check-out per person per day (the old tracker's records; the hourly log edits these)
  const keyOf = attendanceNameMatcher(employees);
  // name under which a person's hourly records are stored: the old tracker's spelling if it has one, else the Odoo name
  const recName = {};
  employees.forEach(e => { recName[e.key] = e.name; });
  db.prepare("SELECT name FROM attendance_employees").all().forEach(r => { const k = keyOf(r.name); if (k) recName[k] = r.name; });
  db.prepare("SELECT employee, date, type, half_with, check_in, check_out, leave_start, leave_end, lunch_break FROM attendance_records WHERE date LIKE ?")
    .all(prefix + "%").forEach(r => {
      const k = keyOf(r.employee);
      if (!k) return;
      if (r.employee === recName[k]) (hourly[k] = hourly[k] || {})[r.date] = { in: r.check_in || "", out: r.check_out || "", type: r.type || "",
        leaveStart: r.leave_start || "", leaveEnd: r.leave_end || "", halfWith: r.half_with || "", lunchBreak: !!r.lunch_break };
      const partial = (r.type === "paid_leave" || r.type === "unpaid_leave") && r.leave_start && r.leave_end && r.check_in && r.check_out;
      let hint = "";
      if (r.type === "holiday") hint = "RT";
      else if ((r.type === "paid_leave" || r.type === "unpaid_leave") && !partial) hint = r.type === "unpaid_leave" ? "U" : "I";
      else if (r.type === "half_holiday" && r.half_with) hint = r.half_with === "unpaid_leave" ? "U" : "I";
      if (hint) (legacy[k] = legacy[k] || {})[r.date] = hint;
    });
  const holidays = db.prepare("SELECT date, name_tr, name_en, half FROM attendance_holidays WHERE date LIKE ? ORDER BY date").all(prefix + "%");
  // approved leave from Odoo (Time Off): a full day -> L (sick leave type "Rapor" -> R); hourly / half-day leave -> hours on that day
  const leaves = {};
  let leavesError = "";
  if (fromOdoo) {
    try {
      const last = new Date(year, month, 0).getDate();
      const mStart = `${prefix}-01`, mEnd = `${prefix}-${String(last).padStart(2, "0")}`;
      const rows = await odooExec("hr.leave", "search_read",
        [[["state", "=", "validate"], ["request_date_from", "<=", mEnd], ["request_date_to", ">=", mStart]]],
        { fields: ["employee_id", "holiday_status_id", "request_date_from", "request_date_to", "request_unit_hours", "request_unit_half", "number_of_hours", "number_of_days"] });
      (rows || []).forEach(l => {
        if (!l.employee_id) return;
        const k = "o:" + l.employee_id[0], type = l.holiday_status_id ? l.holiday_status_id[1] : "";
        const sick = /rapor|sick|hastal/i.test(type);
        const unpaid = /ücretsiz|ucretsiz|unpaid/i.test(type);
        const oneDay = l.request_date_from === l.request_date_to;
        const hoursOnly = oneDay && ((l.request_unit_hours && (l.number_of_hours || 0) < 9) || (l.request_unit_half && (l.number_of_days || 0) <= 0.5));
        const mine = leaves[k] = leaves[k] || {};
        if (hoursOnly) {
          const d = l.request_date_from, h = l.number_of_hours || 4.5;
          mine[d] = { ...(mine[d] || {}), hours: Math.round(((mine[d]?.hours || 0) + h) * 100) / 100, type };
          return;
        }
        const [y1, m1, d1] = l.request_date_from.split("-").map(Number), [y2, m2, d2] = l.request_date_to.split("-").map(Number);
        for (let t = Date.UTC(y1, m1 - 1, d1); t <= Date.UTC(y2, m2 - 1, d2); t += 86400000) {
          const d = new Date(t).toISOString().slice(0, 10);
          if (d >= mStart && d <= mEnd) mine[d] = { ...(mine[d] || {}), code: sick ? "R" : unpaid ? "U" : "L", type };
        }
      });
    } catch (e) { leavesError = e.message; }
  }
  // this month's decisions + what the previous month carried over into this one
  const monthRows = {}, carryIn = {};
  db.prepare("SELECT * FROM attendance_month WHERE ym = ?").all(prefix).forEach(r => {
    monthRows[r.emp_key] = { added_ot: r.added_ot || 0, net_dec: r.net_dec || "", leave_dec: r.leave_dec || "", ot_dec: r.ot_dec || "" };
  });
  const prevYm = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
  db.prepare("SELECT * FROM attendance_month WHERE ym = ?").all(prevYm).forEach(r => {
    const c = { net: r.net_dec === "carry" ? r.net_carry || 0 : 0, hourLeave: r.leave_dec === "carry" ? r.leave_carry || 0 : 0, overtime: r.ot_dec === "carry" ? r.ot_carry || 0 : 0 };
    if (c.net || c.hourLeave || c.overtime) carryIn[r.emp_key] = c;
  });
  res.json({ employees, cells, legacy, hourly, recName, leaves, holidays, fromOdoo, odooError, leavesError, month: monthRows, carryIn, prevYm });
});
// PUT /attendance/sheet/:empKey/:date { code?, multinet?, travel?, worked?, emp_name? } — code '' = back to automatic; worked null = automatic
app.put("/attendance/sheet/:empKey/:date", authenticate, (req, res) => {
  const { empKey, date } = req.params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^[on]:/.test(empKey)) return res.status(400).json({ error: "bad key or date" });
  const b = req.body || {};
  // days after an employee's Odoo Departure date are locked
  const gone = (_attOdooEmp.list || []).find(e => e.key === empKey);
  if (gone && gone.departure && date > gone.departure) return res.status(409).json({ error: "left the company on " + gone.departure });
  const cur = db.prepare("SELECT code, multinet, travel, worked FROM attendance_sheet WHERE emp_key = ? AND date = ?").get(empKey, date)
    || { code: "", multinet: null, travel: null, worked: null };
  const next = { ...cur };
  if ("code" in b) {
    if (!ATT_SHEET_CODES.has(b.code)) return res.status(400).json({ error: "unknown code" });
    next.code = b.code;
  }
  if ("multinet" in b) next.multinet = b.multinet == null ? null : (b.multinet ? 1 : 0);
  if ("travel" in b) next.travel = b.travel == null ? null : (b.travel ? 1 : 0);
  if ("worked" in b) next.worked = b.worked == null ? null : (b.worked ? 1 : 0);
  db.prepare(`
    INSERT INTO attendance_sheet (emp_key, emp_name, date, code, multinet, travel, worked, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
    ON CONFLICT(emp_key, date) DO UPDATE SET code = excluded.code, multinet = excluded.multinet, travel = excluded.travel, worked = excluded.worked,
      emp_name = CASE WHEN excluded.emp_name <> '' THEN excluded.emp_name ELSE attendance_sheet.emp_name END,
      updated_at = CURRENT_TIMESTAMP, updated_by = excluded.updated_by
  `).run(empKey, String(b.emp_name || ""), date, next.code, next.multinet, next.travel, next.worked, String(req.user?.name || req.user?.email || ""));
  res.json({ ok: true, cell: next });
});
// PUT /attendance/month/:empKey/:ym  (admin) { added_ot? (minutes) } or { item: net|hourLeave|overtime, decision: ''|include|carry, amount? (minutes) }
app.put("/attendance/month/:empKey/:ym", authenticate, requireAdmin, (req, res) => {
  const { empKey, ym } = req.params;
  if (!/^\d{4}-\d{2}$/.test(ym) || !/^[on]:/.test(empKey)) return res.status(400).json({ error: "bad key or month" });
  const b = req.body || {};
  db.prepare("INSERT OR IGNORE INTO attendance_month (emp_key, ym) VALUES (?, ?)").run(empKey, ym);
  const who = String(req.user?.name || req.user?.email || "");
  if ("added_ot" in b) {
    const v = Math.round(Number(b.added_ot) || 0);
    if (v < 0 || v > 31 * 24 * 60) return res.status(400).json({ error: "bad overtime" });
    db.prepare("UPDATE attendance_month SET added_ot = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE emp_key = ? AND ym = ?").run(v, who, empKey, ym);
  }
  if ("item" in b) {
    const col = { net: ["net_dec", "net_carry"], hourLeave: ["leave_dec", "leave_carry"], overtime: ["ot_dec", "ot_carry"] }[b.item];
    if (!col || !["", "include", "carry"].includes(b.decision)) return res.status(400).json({ error: "bad item or decision" });
    const amount = b.decision === "carry" ? Math.round(Number(b.amount) || 0) : 0;
    db.prepare(`UPDATE attendance_month SET ${col[0]} = ?, ${col[1]} = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE emp_key = ? AND ym = ?`)
      .run(b.decision, amount, who, empKey, ym);
  }
  const r = db.prepare("SELECT added_ot, net_dec, leave_dec, ot_dec FROM attendance_month WHERE emp_key = ? AND ym = ?").get(empKey, ym);
  res.json({ ok: true, month: r });
});

// POST /attendance/sheet/push { year, month, rows: [{ emp_key, name, company, days: [{date, code}], summary: {...} }] }
// The sheet -> Odoo: every day becomes work entries (automation "SNS ERP mesai -> iş girişleri" understands the codes;
// L is left to Odoo, Sunday skipped, payslip / Odoo-leave days skipped) and the month's totals go to x_puantaj_ay
// ("Aylık Puantaj", one record per person per month). Sent by the screen ~30 s after a change, and by the month button.
app.post("/attendance/sheet/push", authenticate, async (req, res) => {
  const { year, month, rows } = req.body || {};
  if (!year || !month || !Array.isArray(rows)) return res.status(400).json({ error: "year, month, rows required" });
  const ym = `${year}-${String(month).padStart(2, "0")}`;
  const items = [];
  const valid = rows.filter(r => /^o:\d+$/.test(r.emp_key || ""));
  valid.forEach(r => (r.days || []).forEach(d => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d.date || "") && d.date.startsWith(ym) && ATT_SHEET_CODES.has(d.code) && d.code)
      items.push({ emp_id: parseInt(r.emp_key.slice(2), 10), name: r.name || "", date: d.date, code: d.code });
  }));
  try {
    const result = items.length ? await pushAttendanceToOdoo(items) : { yazildi: 0, ayni: 0 };
    const h = m => Math.round(((Number(m) || 0) / 60) * 100) / 100;
    let puantaj = 0;
    for (const r of valid) {
      const s = r.summary || {}, empId = parseInt(r.emp_key.slice(2), 10);
      const vals = {
        x_employee_id: empId, x_ym: ym, x_donem: `${ym}-01`, x_sirket: r.company || "",
        x_m: s.M || 0, x_ht: s.HT || 0, x_rt: s.RT || 0, x_l: s.L || 0, x_i: s.I || 0, x_u: s.U || 0, x_r: s.R || 0,
        x_multinet_gun: s.multinet || 0, x_seyahat_gun: s.travel || 0, x_multinet_birim: s.units || 0, x_calisilan_gun: s.worked || 0,
        x_gec_giris: h(s.lateArr), x_erken_giris: h(s.earlyArr), x_erken_cikis: h(s.earlyDep), x_gec_cikis: h(s.lateDep),
        x_toplam_durum: h(s.net), x_saatlik_izin: h(s.hourLeave), x_ek_mesai: h(s.addOT), x_fazla_mesai: h(s.overtime),
        x_devreden_durum: h(s.carried?.net), x_devreden_izin: h(s.carried?.hourLeave), x_devreden_fm: h(s.carried?.overtime),
        x_durum_karar: s.dec?.net || false, x_izin_karar: s.dec?.hourLeave || false, x_fm_karar: s.dec?.overtime || false,
        x_son_aktarim: new Date().toISOString().slice(0, 19).replace("T", " "),
      };
      const found = await odooExec("x_puantaj_ay", "search", [[["x_employee_id", "=", empId], ["x_ym", "=", ym]]], { limit: 1 });
      if (found === null) throw new Error("Odoo connection is not configured on this server (.env)");
      if (found.length) await odooExec("x_puantaj_ay", "write", [found, vals]);
      else await odooExec("x_puantaj_ay", "create", [vals]);
      puantaj++;
    }
    res.json({ ok: true, ...result, puantaj });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// public holidays: everyone reads, admins edit
app.get("/attendance/holidays", authenticate, (req, res) => {
  const y = String(req.query.year || "");
  const rows = /^\d{4}$/.test(y)
    ? db.prepare("SELECT date, name_tr, name_en, half FROM attendance_holidays WHERE date LIKE ? ORDER BY date").all(y + "%")
    : db.prepare("SELECT date, name_tr, name_en, half FROM attendance_holidays ORDER BY date").all();
  res.json(rows);
});
app.put("/attendance/holidays/:date", authenticate, requireAdmin, (req, res) => {
  const { date } = req.params;
  const { name_tr, name_en, half } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !String(name_tr || "").trim()) return res.status(400).json({ error: "date and name required" });
  db.prepare(`INSERT INTO attendance_holidays (date, name_tr, name_en, half) VALUES (?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET name_tr = excluded.name_tr, name_en = excluded.name_en, half = excluded.half`)
    .run(date, String(name_tr).trim(), String(name_en || "").trim(), half ? 1 : 0);
  res.json({ ok: true });
});
app.delete("/attendance/holidays/:date", authenticate, requireAdmin, (req, res) => {
  db.prepare("DELETE FROM attendance_holidays WHERE date = ?").run(req.params.date);
  res.json({ ok: true });
});

// GET /dropdown-options — all custom options grouped by key
app.get("/dropdown-options", authenticate, (req, res) => {
  // Hidden options are only ever sent to admins; everyone else never sees them.
  const isAdm = req.user.role === "admin";
  const rows = db.prepare("SELECT id, dropdown_key, value, hidden FROM dropdown_options ORDER BY dropdown_key, created_at").all()
    .filter(r => isAdm || !r.hidden);
  const grouped = {};
  rows.forEach(r => { (grouped[r.dropdown_key] = grouped[r.dropdown_key] || []).push({ id: r.id, value: r.value, ...(isAdm ? { hidden: !!r.hidden } : {}) }); });
  res.json(grouped);
});

// PUT /dropdown-options/:id/hidden — admin only; toggles visibility for non-admins
app.put("/dropdown-options/:id/hidden", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  db.prepare("UPDATE dropdown_options SET hidden=? WHERE id=?").run(req.body?.hidden ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

// Turkish-aware comparison: İ/I and i/ı differ from the default lowercase
const trKey = s => String(s ?? "").replace(/İ/g, "i").replace(/I/g, "ı")
                                  .toLowerCase().replace(/\s+/g, " ").trim();

function findCaseDuplicate(key, value, exceptId = null) {
  const want = trKey(value);
  return db.prepare("SELECT id, value FROM dropdown_options WHERE dropdown_key=?")
    .all(key)
    .find(r => trKey(r.value) === want && String(r.id) !== String(exceptId));
}

// POST /dropdown-options — admin only
app.post("/dropdown-options", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const { dropdown_key, value } = req.body || {};
  if (!dropdown_key?.trim() || !value?.trim()) return res.status(400).json({ error: "dropdown_key and value required" });
  // The unique index is case-sensitive, so "Hakedişin ..." and "hakedişin ..."
  // both fitted and the list filled up with near-identical entries.
  const dupe = findCaseDuplicate(dropdown_key.trim(), value.trim());
  if (dupe) return res.status(409).json({ error: "Already exists", existing: dupe.value });
  try {
    const r = db.prepare("INSERT INTO dropdown_options (dropdown_key, value) VALUES (?,?)").run(dropdown_key.trim(), value.trim());
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) {
    res.status(409).json({ error: "Already exists" });
  }
});

// PUT /dropdown-options/:id — admin only
app.put("/dropdown-options/:id", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const { value } = req.body || {};
  if (!value?.trim()) return res.status(400).json({ error: "value required" });
  const cur = db.prepare("SELECT dropdown_key FROM dropdown_options WHERE id=?").get(req.params.id);
  if (cur) {
    const dupe = findCaseDuplicate(cur.dropdown_key, value.trim(), req.params.id);
    if (dupe) return res.status(409).json({ error: "Already exists", existing: dupe.value });
  }
  try {
    db.prepare("UPDATE dropdown_options SET value=? WHERE id=?").run(value.trim(), req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(409).json({ error: "Already exists" });
  }
});

// DELETE /dropdown-options/:id — admin only
app.delete("/dropdown-options/:id", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  db.prepare("DELETE FROM dropdown_options WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// ── PUBLIC: programme brochures, linked from WhatsApp buttons ───────────
// A WhatsApp template's button URL is part of the structure Meta approves, so
// changing it later costs another review cycle. That makes the URL the thing
// that must never move — while the file behind it changes every time a
// programme is revised. Hence a fixed key per programme with a swappable file:
// replace public/brochures/icmpd.pdf and every message ever sent still works.
//
// Unauthenticated on purpose: the recipient is a lead who has no login, and
// the whole point of the button is that it opens.
//
// Hits are counted here rather than in Odoo. Meta never reports who clicked a
// template button, and Odoo's "tracked" url_type rewrites the URL in a way
// that would itself need approval — counting at the destination sidesteps both.
db.exec(`
  CREATE TABLE IF NOT EXISTS brochure_hits (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    key     TEXT NOT NULL,
    hit_at  TEXT DEFAULT (datetime('now')),
    ref     TEXT,
    ua      TEXT
  )
`);

const BROCHURE_DIR = path.join(__dirname, "public", "brochures");

app.get("/brochure/:key", (req, res) => {
  // the key names a file we ship; never let it name a path
  const key = String(req.params.key || "").toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(key)) return res.status(404).send("Not found");
  const file = path.join(BROCHURE_DIR, `${key}.pdf`);
  if (!file.startsWith(BROCHURE_DIR) || !fs.existsSync(file)) {
    return res.status(404).send("Not found");
  }
  try {
    db.prepare("INSERT INTO brochure_hits (key, ref, ua) VALUES (?, ?, ?)")
      .run(key, String(req.query.r || "").slice(0, 60),
           String(req.get("user-agent") || "").slice(0, 200));
  } catch (e) { console.warn("[brochure] hit not logged:", e.message); }
  // inline so the phone's viewer opens it instead of downloading a file the
  // recipient then has to go find
  res.type("application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${key}.pdf"`);
  res.setHeader("Cache-Control", "public, max-age=3600");
  fs.createReadStream(file).pipe(res);
});

app.get("/api/brochure-stats", authenticate, (req, res) => {
  const rows = db.prepare(`
    SELECT key, COUNT(*) AS clicks, MIN(hit_at) AS first_at, MAX(hit_at) AS last_at
    FROM brochure_hits GROUP BY key ORDER BY clicks DESC
  `).all();
  res.json({ ok: true, brochures: rows });
});

// ── PUBLIC: KVKK / privacy policy mirror ────────────────────────────────
// Meta refuses to publish the WhatsApp app without a Privacy Policy URL it can
// fetch, and sunandsun.com.tr returns 403 to anything that is not a browser —
// so Meta's crawler sees a rejection and calls the URL invalid, even though
// the page loads fine for people.
//
// This mirrors the real page rather than copying its text: a legal document
// duplicated by hand goes stale, and nobody would notice. Fetched with a
// browser user agent, cached for six hours, and <base> injected so the site's
// own CSS and images still resolve.
//
// Deliberately unauthenticated — a privacy policy that requires a login is not
// a privacy policy.
const PRIVACY_SOURCE = "https://sunandsun.com.tr/kisisel-veri-aydinlatma-metini/";
let _privacyCache = { html: null, at: 0 };

app.get("/privacy", async (req, res) => {
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  if (_privacyCache.html && Date.now() - _privacyCache.at < SIX_HOURS) {
    res.type("html").send(_privacyCache.html);
    return;
  }
  try {
    const r = await fetch(PRIVACY_SOURCE, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "tr-TR,tr;q=0.9",
      },
      redirect: "follow",
    });
    if (!r.ok) throw new Error(`upstream ${r.status}`);
    let html = await r.text();
    // make the page's relative assets and links point back at the real site
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head([^>]*)>/i,
        `<head$1><base href="https://sunandsun.com.tr/">`);
    }
    _privacyCache = { html, at: Date.now() };
    res.type("html").send(html);
  } catch (e) {
    console.warn("[privacy] mirror failed:", e.message);
    // Never 500 here: Meta reads a failure as "invalid policy". Serve
    // something real and point at the canonical copy.
    res.type("html").send(`<!doctype html><html lang="tr"><head>
<meta charset="utf-8"><title>Kişisel Verilerin Korunması Aydınlatma Metni</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
</head><body style="font-family:Arial,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;line-height:1.6;color:#222">
<h1>Kişisel Verilerin Korunması Aydınlatma Metni</h1>
<p>6698 sayılı Kişisel Verilerin Korunması Kanunu kapsamında, veri sorumlusu
sıfatıyla Sun ve Sun Danışmanlık Bilişim Sanayi ve Ticaret Anonim Şirketi ve
bağlı şirketleri tarafından toplanan kişisel verilerin işlenmesine ilişkin
aydınlatma metnine aşağıdaki adresten ulaşabilirsiniz.</p>
<p><a href="${PRIVACY_SOURCE}">${PRIVACY_SOURCE}</a></p>
<p>İletişim: <a href="https://www.sunandsun.com.tr">www.sunandsun.com.tr</a></p>
</body></html>`);
  }
});

// GET /contracts/templates
app.get("/contracts/templates", authenticate, (req, res) => {
  const rows = db.prepare("SELECT id, name, filename, variables, template_type, visible_fields, required_fields, default_party1_id, default_iban, created_at FROM contract_templates ORDER BY name COLLATE NOCASE ASC").all();
  res.json(rows.map(r => ({ ...r, variables: JSON.parse(r.variables), visible_fields: r.visible_fields ? JSON.parse(r.visible_fields) : null, required_fields: r.required_fields ? JSON.parse(r.required_fields) : {} })));
});

// POST /contracts/templates — upload .docx or .html, detect @@var@@ tags
app.post("/contracts/templates", authenticate, upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const isHtml = req.file.originalname.toLowerCase().endsWith(".html");
  const isDocx = req.file.originalname.toLowerCase().endsWith(".docx");
  if (!isDocx && !isHtml) return res.status(400).json({ error: "Only .docx or .html files are supported" });

  const name = (req.body.name || req.file.originalname.replace(/\.(docx|html)$/i, "")).trim();
  const buf  = req.file.buffer;
  let variables = [];

  if (isHtml) {
    const html = buf.toString("utf-8");
    variables = [...new Set([...html.matchAll(/@@([a-zA-Z0-9_]+)@@/g)].map(m => m[1]))];
  } else {
    try {
      const zip = new PizZip(buf);
      const xmlFiles = ["word/document.xml", "word/header1.xml", "word/footer1.xml"];
      const fullXml = xmlFiles.map(f => {
        try { return mergeRuns(zip.file(f)?.asText() || ""); } catch { return ""; }
      }).join("");
      const stripped = fullXml.replace(/<[^>]+>/g, " ");
      variables = [...new Set([...stripped.matchAll(/@@([a-zA-Z0-9_]+)@@/g)].map(m => m[1]))];
    } catch (e) {
      return res.status(400).json({ error: "Could not parse .docx: " + e.message });
    }
  }

  db.prepare("INSERT INTO contract_templates (name, filename, file, variables, template_type) VALUES (?, ?, ?, ?, ?)")
    .run(name, req.file.originalname, buf, JSON.stringify(variables), isHtml ? "html" : "docx");
  res.json({ ok: true, variables });
});

// GET /contracts/templates/:id/content — returns HTML content for preview
app.get("/contracts/templates/:id/content", authenticate, (req, res) => {
  const row = db.prepare("SELECT file, template_type FROM contract_templates WHERE id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (row.template_type !== "html") return res.json({ content: null });
  res.json({ content: row.file.toString("utf-8") });
});

// GET /contracts/templates/:id/preview — clean rendered HTML for any template type
app.get("/contracts/templates/:id/preview", authenticate, async (req, res) => {
  const row = db.prepare("SELECT file, template_type FROM contract_templates WHERE id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  try {
    let html;
    if (row.template_type === "html") {
      html = row.file.toString("utf-8");
      // Replace @@variable@@ tags with a blank underline span
      html = html.replace(/@@[a-zA-Z0-9_]+@@/g, '<span style="display:inline-block;min-width:60px;border-bottom:1.5px solid #aaa;height:1.1em;vertical-align:bottom;opacity:0.5"></span>');
    } else {
      const result = await mammoth.convertToHtml({ buffer: Buffer.from(row.file) });
      // Replace [[var]], {var} docxtemplater placeholders with blank underlines
      html = result.value
        .replace(/\[\[[^\]]+\]\]/g, '<span style="display:inline-block;min-width:60px;border-bottom:1.5px solid #aaa;height:1.1em;vertical-align:bottom;opacity:0.5"></span>')
        .replace(/\{[^}]+\}/g, '<span style="display:inline-block;min-width:60px;border-bottom:1.5px solid #aaa;height:1.1em;vertical-align:bottom;opacity:0.5"></span>');
      html = `<html><body style="font-family:serif;padding:32px;max-width:800px;margin:0 auto;line-height:1.6">${html}</body></html>`;
    }
    res.json({ html });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /contracts/templates/:id/name
app.put("/contracts/templates/:id/name", authenticate, (req, res) => {
  const { name } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: "Name required" });
  db.prepare("UPDATE contract_templates SET name=? WHERE id=?").run(name.trim(), req.params.id);
  res.json({ ok: true });
});

// PUT /contracts/templates/:id/iban
app.put("/contracts/templates/:id/iban", authenticate, (req, res) => {
  db.prepare("UPDATE contract_templates SET default_iban=? WHERE id=?").run(req.body.default_iban || null, req.params.id);
  res.json({ ok: true });
});

// PUT /contracts/templates/:id/party1
app.put("/contracts/templates/:id/party1", authenticate, (req, res) => {
  const { default_party1_id } = req.body || {};
  db.prepare("UPDATE contract_templates SET default_party1_id=? WHERE id=?").run(default_party1_id || null, req.params.id);
  res.json({ ok: true });
});

// PUT /contracts/templates/:id/required — admin only: which form fields are obligatory
app.put("/contracts/templates/:id/required", authenticate, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const clean = {};
  for (const [k, v] of Object.entries(req.body?.required_fields || {})) if (v === false) clean[k] = false; // false = admin exempted this field
  db.prepare("UPDATE contract_templates SET required_fields=? WHERE id=?").run(JSON.stringify(clean), req.params.id);
  res.json({ ok: true, required_fields: clean });
});

// PUT /contracts/templates/:id/fields
app.put("/contracts/templates/:id/fields", authenticate, (req, res) => {
  db.prepare("UPDATE contract_templates SET visible_fields=? WHERE id=?").run(JSON.stringify(req.body.visible_fields ?? null), req.params.id);
  res.json({ ok: true });
});

// ── Editing a template's wording in place ──────────────────────────────
// The .docx is NOT converted to HTML. Contracts are legal documents and the
// generator does Word-specific work on them (bold injection per field, [[ ]]
// docxtemplater tags, @@var@@ tags split across runs). So the text inside the
// existing XML is edited and everything else is left exactly as Word wrote it.

const DOCX_PARTS = ["word/document.xml", "word/header1.xml", "word/header2.xml",
                    "word/header3.xml", "word/footer1.xml", "word/footer2.xml",
                    "word/footer3.xml"];

const escXml = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
                                   .replace(/>/g, "&gt;");
const unescXml = s => String(s ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
                                     .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
                                     .replace(/&amp;/g, "&");

// every <w:p> block in a part, with its plain text
function paraBlocks(xml) {
  const out = [];
  const re = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let m;
  while ((m = re.exec(xml))) {
    const block = m[0];
    const text = [...block.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
      .map(x => x[1]).join("");
    out.push({ start: m.index, end: m.index + block.length, block,
               text: unescXml(text) });
  }
  return out;
}

// Patch newText into the paragraph with as little formatting damage as
// possible. Word often splits a paragraph's sentence into several runs with
// different <w:rPr> (e.g. a bold clause number followed by plain body text),
// so a naive "replace everything" blows that formatting away. Instead we
// diff newText against the paragraph's current text (common prefix/suffix)
// and, when the changed region sits inside a single run, rewrite only that
// run's <w:t> — every other run, and its bold/italic/font, is left
// byte-for-byte untouched. Only when the edit crosses a run boundary (e.g.
// the whole paragraph was rewritten) do we fall back to collapsing into the
// first run's formatting — that is the one remaining limitation and the UI
// warns about it.
function setParaText(block, newText) {
  const runs = [];
  const re = /<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g;
  let m;
  while ((m = re.exec(block))) {
    runs.push({ start: m.index, end: m.index + m[0].length, xml: m[0] });
  }
  const textRuns = runs.filter(r => /<w:t(?:\s[^>]*)?>/.test(r.xml));
  if (!textRuns.length) return null;          // image-only paragraph, skip

  const runTexts = textRuns.map(r => {
    const tm = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/.exec(r.xml);
    return tm ? unescXml(tm[1]) : "";
  });
  const oldText = runTexts.join("");

  if (oldText === newText) return block;      // nothing to do

  let prefix = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix++;
  let suffix = 0;
  const maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix);
  while (suffix < maxSuffix &&
         oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix++;

  const midStart = prefix, midEnd = oldText.length - suffix;
  let pos = 0, runIdx = -1, localStart = -1, localEnd = -1;
  for (let i = 0; i < runTexts.length; i++) {
    const start = pos, end = pos + runTexts[i].length;
    if (midStart >= start && midEnd <= end) { runIdx = i; localStart = midStart - start; localEnd = midEnd - start; break; }
    pos = end;
  }

  if (runIdx !== -1) {
    const target = textRuns[runIdx];
    const newRunText = runTexts[runIdx].slice(0, localStart)
      + newText.slice(prefix, newText.length - suffix)
      + runTexts[runIdx].slice(localEnd);
    const replaced = target.xml.replace(
      /<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/,
      `<w:t xml:space="preserve">${escXml(newRunText)}</w:t>`);
    return block.slice(0, target.start) + replaced + block.slice(target.end);
  }

  // Fallback: the edit crosses a run boundary — collapse to the first run.
  let out = block;
  for (let i = textRuns.length - 1; i >= 1; i--) {   // back to front keeps indices valid
    out = out.slice(0, textRuns[i].start) + out.slice(textRuns[i].end);
  }
  const first = textRuns[0];
  const replaced = first.xml.replace(
    /<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/,
    `<w:t xml:space="preserve">${escXml(newText)}</w:t>`);
  return out.slice(0, first.start) + replaced + out.slice(first.start + first.xml.length);
}

const findPlaceholders = t =>
  [...String(t).matchAll(/@@[a-zA-Z0-9_]+@@|\[\[[^\]\n]+\]\]/g)].map(x => x[0]);

// GET /contracts/templates/:id/paragraphs — the editable text of a template
app.get("/contracts/templates/:id/paragraphs", authenticate, (req, res) => {
  const row = db.prepare("SELECT file, template_type, name FROM contract_templates WHERE id=?")
    .get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });

  if (row.template_type === "html") {
    return res.json({ type: "html", name: row.name,
                      content: row.file.toString("utf-8") });
  }
  try {
    const zip = new PizZip(row.file);
    const paragraphs = [];
    for (const part of DOCX_PARTS) {
      const f = zip.file(part);
      if (!f) continue;
      const xml = f.asText();
      // a <w:p> sitting inside <w:tbl> is a table cell — worth showing in the UI
      const tableRanges = [];
      const tblRe = /<w:tbl(?:\s[^>]*)?>[\s\S]*?<\/w:tbl>/g;
      let t;
      while ((t = tblRe.exec(xml))) tableRanges.push([t.index, t.index + t[0].length]);

      paraBlocks(xml).forEach((p, i) => {
        if (!p.text.trim()) return;                       // skip blank spacers
        if (!/<w:t(?:\s[^>]*)?>/.test(p.block)) return;
        paragraphs.push({
          id: `${part}|${i}`,
          part: part.replace("word/", "").replace(".xml", ""),
          index: i,
          text: p.text,
          inTable: tableRanges.some(([a, b]) => p.start >= a && p.end <= b),
          placeholders: findPlaceholders(p.text),
        });
      });
    }
    res.json({ type: "docx", name: row.name, paragraphs });
  } catch (e) {
    res.status(500).json({ error: "Could not read the template: " + e.message });
  }
});

// PUT /contracts/templates/:id/paragraphs — save edited wording
app.put("/contracts/templates/:id/paragraphs", authenticate, (req, res) => {
  const { edits, content, note, force } = req.body || {};
  const row = db.prepare("SELECT * FROM contract_templates WHERE id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });

  const keepVersion = () =>
    db.prepare(`INSERT INTO contract_template_versions
                (template_id, file, filename, note, saved_by, saved_by_name)
                VALUES (?,?,?,?,?,?)`)
      .run(row.id, row.file, row.filename, note || null,
           req.user.id, req.user.name || req.user.email);

  // --- HTML templates: straight text replacement
  if (row.template_type === "html") {
    if (typeof content !== "string") return res.status(400).json({ error: "content required" });
    const before = findPlaceholders(row.file.toString("utf-8"));
    const after = findPlaceholders(content);
    const lost = before.filter(p => !after.includes(p));
    if (lost.length && !force) return res.status(409).json({ error: "placeholders_removed", lost });
    keepVersion();
    const buf = Buffer.from(content, "utf-8");
    const variables = [...new Set([...content.matchAll(/@@([a-zA-Z0-9_]+)@@/g)].map(m => m[1]))];
    db.prepare("UPDATE contract_templates SET file=?, variables=? WHERE id=?")
      .run(buf, JSON.stringify(variables), row.id);
    return res.json({ ok: true, changed: 1 });
  }

  if (!edits || typeof edits !== "object")
    return res.status(400).json({ error: "edits required" });

  try {
    const zip = new PizZip(row.file);
    // group the edits by the part they belong to
    const byPart = {};
    for (const [id, text] of Object.entries(edits)) {
      const [part, idx] = String(id).split("|");
      (byPart[part] ||= []).push([Number(idx), text]);
    }

    // check no placeholder was lost before writing anything
    const lost = [];
    for (const [part, list] of Object.entries(byPart)) {
      const f = zip.file(part);
      if (!f) continue;
      const blocks = paraBlocks(f.asText());
      for (const [idx, text] of list) {
        if (!blocks[idx]) continue;
        const before = findPlaceholders(blocks[idx].text);
        const after = findPlaceholders(text);
        for (const p of before) if (!after.includes(p)) lost.push(p);
      }
    }
    if (lost.length && !force)
      return res.status(409).json({ error: "placeholders_removed", lost: [...new Set(lost)] });

    let changed = 0;
    for (const [part, list] of Object.entries(byPart)) {
      const f = zip.file(part);
      if (!f) continue;
      let xml = f.asText();
      const blocks = paraBlocks(xml);
      // apply back to front so earlier offsets stay valid
      for (const [idx, text] of list.sort((a, b) => b[0] - a[0])) {
        const b = blocks[idx];
        if (!b || b.text === text) continue;
        const rebuilt = setParaText(b.block, text);
        if (!rebuilt) continue;
        xml = xml.slice(0, b.start) + rebuilt + xml.slice(b.end);
        changed++;
      }
      if (changed) zip.file(part, xml);
    }
    if (!changed) return res.json({ ok: true, changed: 0 });

    keepVersion();
    const buf = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
    // re-detect variables from the saved file
    let variables = [];
    try {
      const z2 = new PizZip(buf);
      const full = DOCX_PARTS.map(p => {
        try { return mergeRuns(z2.file(p)?.asText() || ""); } catch { return ""; }
      }).join("").replace(/<[^>]+>/g, " ");
      variables = [...new Set([...full.matchAll(/@@([a-zA-Z0-9_]+)@@/g)].map(m => m[1]))];
    } catch {}
    db.prepare("UPDATE contract_templates SET file=?, variables=? WHERE id=?")
      .run(buf, JSON.stringify(variables.length ? variables : JSON.parse(row.variables)), row.id);
    res.json({ ok: true, changed });
  } catch (e) {
    console.error("[templates/paragraphs]", e);
    res.status(500).json({ error: e.message });
  }
});

// GET /contracts/templates/:id/versions
app.get("/contracts/templates/:id/versions", authenticate, (req, res) => {
  res.json(db.prepare(`SELECT id, note, saved_by_name, created_at, length(file) AS bytes
                       FROM contract_template_versions WHERE template_id=?
                       ORDER BY id DESC`).all(req.params.id));
});

// POST /contracts/templates/:id/revert/:versionId — undo an edit
app.post("/contracts/templates/:id/revert/:versionId", authenticate, (req, res) => {
  const row = db.prepare("SELECT * FROM contract_templates WHERE id=?").get(req.params.id);
  const ver = db.prepare("SELECT * FROM contract_template_versions WHERE id=? AND template_id=?")
    .get(req.params.versionId, req.params.id);
  if (!row || !ver) return res.status(404).json({ error: "Not found" });
  // the current file becomes a version too, so a revert can itself be undone
  db.prepare(`INSERT INTO contract_template_versions
              (template_id, file, filename, note, saved_by, saved_by_name)
              VALUES (?,?,?,?,?,?)`)
    .run(row.id, row.file, row.filename, "geri alma öncesi",
         req.user.id, req.user.name || req.user.email);
  db.prepare("UPDATE contract_templates SET file=? WHERE id=?").run(ver.file, row.id);
  res.json({ ok: true });
});

// DELETE /contracts/templates/:id
app.delete("/contracts/templates/:id", authenticate, (req, res) => {
  db.prepare("DELETE FROM contract_templates WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// POST /contracts/generate — fill template and return PDF or Word
// Logical form field -> the data keys that hold its value (per program for the program fields).
const REQ_FIELD_LABELS = {
  party2_name: "Client Title", party2_tax_office: "Tax Office", party2_tax_no: "Tax Number", party2_address: "Address",
  financier: "Financier", program_name: "Program Name", down_payment: "Service Fee", down_payment_deadline: "Service Fee Deadline",
  success_bonus_type: "Success Bonus Type", success_bonus_type_2: "Success Bonus Type 2", success_bonus: "Success Bonus 1 (%)",
  sb1ddl: "Success Bonus 1 Deadline", sb1ddl_type: "Success Bonus 1 Deadline Type", success_bonus_2: "Success Bonus 2 (%)",
  success_bonus_2_deadline: "Success Bonus 2 Deadline", sb1ddl_2_type: "Success Bonus 2 Deadline Type",
  contract_date: "Contract Date", notes: "Notes", payment_schedule: "Payment Schedule",
};
const REQ_PROGRAM_KEYS = {
  program_name: ["program_name", "program2_name", "program3_name"],
  down_payment: ["down_payment", "program2_fee", "program3_fee"],
  down_payment_deadline: ["down_payment_deadline", "program2_fee_deadline", "program3_fee_deadline"],
  success_bonus: ["success_bonus", "program2_bonus", "program3_bonus"],
  sb1ddl: ["sb1ddl", "program2_bonus_deadline", "program3_bonus_deadline"],
  success_bonus_2: ["success_bonus_2", "program2_bonus_2", "program3_bonus_2"],
  success_bonus_2_deadline: ["success_bonus_2_deadline", "program2_bonus_2_deadline", "program3_bonus_2_deadline"],
};
const REQ_HTML_KEYS = ["party2_name", "financier", "program_name", "down_payment", "success_bonus", "success_bonus_type", "success_bonus_type_2", "contract_date", "notes"];
// A sub-field is only on the form while its parent field is visible.
const REQ_PARENT = { down_payment_deadline: "down_payment", sb1ddl: "success_bonus", sb1ddl_type: "sb1ddl", success_bonus_2_deadline: "success_bonus_2", sb1ddl_2_type: "success_bonus_2_deadline", success_bonus_type_2: "success_bonus_2" };
function missingRequiredFields(tplRow, data) {
  let req = {}, vis = {};
  try { req = tplRow.required_fields ? JSON.parse(tplRow.required_fields) : {}; } catch {}
  try { vis = tplRow.visible_fields ? JSON.parse(tplRow.visible_fields) : {}; } catch {}
  const isHtml = tplRow.template_type === "html" || (tplRow.filename || "").toLowerCase().endsWith(".html");
  const nProg = Math.min(3, Math.max(1, Number(data._programCount) || 1));
  const empty = v => v === undefined || v === null || String(v).trim() === "";
  const out = [];
  // Every visible field is obligatory unless an admin exempted it (req[k] === false).
  for (const k of Object.keys(REQ_FIELD_LABELS)) {
    if (k === "payment_schedule" || req[k] === false || vis?.[k] === false) continue; // installments may be left empty
    if (REQ_PARENT[k] && vis?.[REQ_PARENT[k]] === false) continue;
    if (isHtml && !REQ_HTML_KEYS.includes(k)) continue; // the simplified pricing form shows only some fields
    if (k === "payment_schedule") { if (!Array.isArray(data.payment_schedule) || !data.payment_schedule.length) out.push(REQ_FIELD_LABELS[k]); continue; }
    const keys = REQ_PROGRAM_KEYS[k] ? REQ_PROGRAM_KEYS[k].slice(0, nProg) : [k];
    if (keys.some(dk => empty(data[dk]))) out.push(REQ_FIELD_LABELS[k]);
  }
  return out;
}

app.post("/contracts/generate", authenticate, async (req, res) => {
  const { templateId, data, format, filename } = req.body || {};
  const returnWord = format === "word";
  // Word copies are editable, so only admins may download them.
  if (returnWord && req.user.role !== "admin") return res.status(403).json({ error: "Word downloads are restricted to admins." });
  const row = db.prepare("SELECT * FROM contract_templates WHERE id=?").get(templateId);
  if (!row) return res.status(404).json({ error: "Template not found" });
  // Admin-chosen obligatory fields: refuse the file while any visible one is empty.
  const missingReq = missingRequiredFields(row, data || {});
  if (missingReq.length) return res.status(400).json({ error: "Zorunlu alanlar boş / Required fields are empty: " + missingReq.join(", ") });

  const tmpId   = Date.now() + "_" + Math.random().toString(36).slice(2);
  const pdfPath = path.join(TMP_DIR, tmpId + ".pdf");

  // ── HTML template path ────────────────────────────────────────────
  const isHtmlTemplate = row.template_type === "html" || (row.filename || "").toLowerCase().endsWith(".html");
  if (isHtmlTemplate) {
    try {
      let html = row.file.toString("utf-8");
      for (const [key, val] of Object.entries(data)) {
        if (key === "payment_schedule") continue;
        html = html.split(`@@${key}@@`).join(String(val ?? ""));
      }
      // Clear any remaining unfilled variables
      html = html.replace(/@@[a-zA-Z0-9_]+@@/g, "");
      const htmlPath = path.join(TMP_DIR, tmpId + ".html");
      fs.writeFileSync(htmlPath, html, "utf-8");
      // Use Edge via Puppeteer for full CSS support
      const browser = await puppeteer.launch({ executablePath: EDGE_PATH, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
      const page = await browser.newPage();
      await page.goto("file:///" + htmlPath.replaceAll("\\", "/"), { waitUntil: "networkidle0" });
      const pdfBytes = await page.pdf({ width: "338.67mm", height: "190.5mm", printBackground: true, margin: { top: "0mm", bottom: "0mm", left: "0mm", right: "0mm" } });
      await browser.close();
      fs.unlinkSync(htmlPath);
      fs.writeFileSync(pdfPath, pdfBytes);
      const cInfo = db.prepare("INSERT INTO contracts (template_id, template_name, data, created_by, created_by_name) VALUES (?,?,?,?,?)")
        .run(templateId, row.name, JSON.stringify(data), req.user.id, req.user.name || req.user.email);
      finalizeContractDoc(cInfo.lastInsertRowid, "pdf", pdfBytes, data, req.user);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", "attachment");
      return res.send(pdfBytes);
    } catch (e) {
      console.error("[contracts/generate html]", e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── docxtemplater path (templates using [[ ]] syntax) ───────
  let isDocxtemplater = false;
  try {
    const zipCheck = new PizZip(row.file);
    const xmlCheck = mergeRuns(zipCheck.file("word/document.xml")?.asText() || "");
    isDocxtemplater = xmlCheck.includes("[[");
  } catch {}

  if (isDocxtemplater) {
    try {
      const zip = new PizZip(row.file);
      // Pre-process: add bold to runs containing template tags for fields that should be bold
      {
        const boldFields = [
          ...["down_payment","down_payment_2","program2_fee","program2_fee_2","program3_fee","program3_fee_2"],
          ...["success_bonus","success_bonus_2","program2_bonus","program2_bonus_2","program3_bonus","program3_bonus_2"],
          "contract_date","sb1ddl","down_payment_deadline","payment_date","down_payment",
        ];
        const addBoldToTag = (xml, tag) => {
          if (!xml.includes(tag)) return xml;
          let out = xml, from = 0;
          while (true) {
            const idx = out.indexOf(tag, from);
            if (idx < 0) break;
            const rStart = Math.max(out.lastIndexOf("<w:r>", idx), out.lastIndexOf("<w:r ", idx));
            const rEnd = out.indexOf("</w:r>", idx) + "</w:r>".length;
            if (rStart < 0 || rEnd <= rStart) { from = idx + 1; continue; }
            const run = out.slice(rStart, rEnd);

            // Find <w:t> boundaries within this run
            const tOpenIdx = run.indexOf("<w:t");
            const tOpenEnd = run.indexOf(">", tOpenIdx) + 1;
            const tCloseIdx = run.indexOf("</w:t>");
            if (tOpenIdx < 0 || tCloseIdx < 0) { from = idx + 1; continue; }

            const tContent = run.slice(tOpenEnd, tCloseIdx);
            const tagPosInT = idx - rStart - tOpenEnd;
            const before = tContent.slice(0, tagPosInT);
            const after = tContent.slice(tagPosInT + tag.length);

            // Extract rPr and run opening tag
            const rTagMatch = run.match(/^(<w:r(?:\s[^>]*)?>)/);
            const rOpenTag = rTagMatch ? rTagMatch[1] : "<w:r>";
            const rPrMatch = run.match(/(<w:rPr(?:\s[^>]*)?>)([\s\S]*?)(<\/w:rPr>)/);
            const rPr = rPrMatch ? rPrMatch[0] : "";

            // Build bold rPr: strip b/bCs, add fresh
            const boldRPr = rPr
              ? rPr.replace(/<w:b(?:\s[^>]*)?\/>/g, "").replace(/<w:bCs(?:\s[^>]*)?\/>/g, "")
                   .replace(/<w:rPr(?:\s[^>]*)?>/, m => m + "<w:b/><w:bCs/>")
              : "<w:rPr><w:b/><w:bCs/></w:rPr>";

            const sp = ' xml:space="preserve"';
            let newContent = "";
            if (before) newContent += `${rOpenTag}${rPr}<w:t${sp}>${before}</w:t></w:r>`;
            newContent += `${rOpenTag}${boldRPr}<w:t>${tag}</w:t></w:r>`;
            if (after) newContent += `${rOpenTag}${rPr}<w:t${sp}>${after}</w:t></w:r>`;

            out = out.slice(0, rStart) + newContent + out.slice(rEnd);
            from = rStart + newContent.length;
          }
          return out;
        };
        for (const fname of ["word/document.xml"]) {
          const f = zip.file(fname);
          if (!f) continue;
          let xml = f.asText();
          for (const field of boldFields) xml = addBoldToTag(xml, `[[${field}]]`);
          zip.file(fname, xml);
        }
      }
      const doc = new Docxtemplater(zip, {
        paragraphLoop: true, linebreaks: true, delimiters: { start: "[[", end: "]]" },
        nullGetter: () => "",
      });
      const fmtTL = v => {
        const n = parseFloat(String(v ?? "").replace(/[^\d.]/g, ""));
        if (!v || isNaN(n)) return String(v ?? "");
        return n.toLocaleString("tr-TR", { maximumFractionDigits: 0 }) + " TL + KDV";
      };
      const fmtPct = v => v ? `%${v} + KDV` : "";
      const fmtDate = v => {
        const m = String(v ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
        return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v ?? "");
      };
      const feeFields = ["down_payment","down_payment_2","program2_fee","program2_fee_2","program3_fee","program3_fee_2"];
      const pctFields = ["success_bonus","success_bonus_2","program2_bonus","program2_bonus_2","program3_bonus","program3_bonus_2"];
      const renderData = { ...data };
      for (const f of feeFields) { if (renderData[f]) renderData[f] = fmtTL(renderData[f]); }
      for (const f of pctFields) { if (renderData[f]) renderData[f] = fmtPct(renderData[f]); }
      if (renderData.contract_date) renderData.contract_date = fmtDate(renderData.contract_date);
      const schedule = (data.payment_schedule || []).map(r => ({
        payment_subject: r.subject === "other" ? (r.subjectCustom || "") : (r.subject || "Hizmet Başlangıç Ücreti"),
        payment_date: r.dateType === "text" ? (r.dateText || "") : fmtDate(r.date || ""),
        down_payment: fmtTL(r.amount || ""),
      }));
      doc.render({ ...renderData, payment_schedule: schedule });
      let docxBuf = doc.getZip().generate({ type: "nodebuffer", compression: "DEFLATE" });

      // Handle @@payment_schedule@@ placeholder (injected by migration into legacy templates)
      {
        const scheduleRows2 = (data.payment_schedule || []);
        const scheduleXml2 = scheduleRows2.length > 0 ? buildScheduleTable(scheduleRows2) : "";
        const zip5 = new PizZip(docxBuf);
        const xmlFiles5 = Object.keys(zip5.files).filter(f => f.startsWith("word/") && f.endsWith(".xml"));
        let changed5 = false;
        for (const fname of xmlFiles5) {
          const f5 = zip5.file(fname);
          if (!f5) continue;
          let xml5 = f5.asText();
          if (!xml5.includes("@@payment_schedule@@")) continue;
          xml5 = replacePaymentSchedule(xml5, scheduleXml2);
          zip5.file(fname, xml5);
          changed5 = true;
        }
        if (changed5) docxBuf = zip5.generate({ type: "nodebuffer", compression: "DEFLATE" });
      }

      // Replace @@vakifbank_clause@@ injected by migration 8 into the sb1ddl paragraph
      if (data.vakifbank_clause !== undefined) {
        const zip6 = new PizZip(docxBuf);
        const xmlFiles6 = Object.keys(zip6.files).filter(f => f.startsWith("word/") && f.endsWith(".xml"));
        let changed6 = false;
        for (const fname of xmlFiles6) {
          const f6 = zip6.file(fname);
          if (!f6) continue;
          let xml6 = f6.asText();
          if (!xml6.includes("@@vakifbank_clause@@")) continue;
          xml6 = xml6.split("@@vakifbank_clause@@").join(escapeXml(data.vakifbank_clause || ""));
          zip6.file(fname, xml6);
          changed6 = true;
        }
        if (changed6) docxBuf = zip6.generate({ type: "nodebuffer", compression: "DEFLATE" });
      }

      // Fix digit + "gün" — same run and cross-run cases
      {
        const zip7 = new PizZip(docxBuf);
        let fix7 = false;
        for (const fname of Object.keys(zip7.files).filter(f => f.startsWith("word/") && f.endsWith(".xml"))) {
          const f7 = zip7.file(fname);
          if (!f7) continue;
          let xml7 = f7.asText();
          // Same run: digit immediately followed by gün inside one <w:t>
          let fixed = xml7.replace(/<w:t([^>]*)>([\s\S]*?)<\/w:t>/g, (m, attrs, content) => {
            const c2 = content.replace(/(\d)(gün)/gi, "$1 $2");
            return c2 !== content ? `<w:t${attrs}>${c2}</w:t>` : m;
          });
          // Cross-run: digit ends one <w:t>, gün starts the next <w:t> within ~500 chars
          fixed = fixed.replace(
            /(\d)(<\/w:t>[\s\S]{0,500}?<w:t(?:[^>]*)?>)(gün)/gi,
            (_, digit, middle, gun) => digit + " " + middle + gun
          );
          if (fixed !== xml7) { zip7.file(fname, fixed); fix7 = true; }
        }
        if (fix7) docxBuf = zip7.generate({ type: "nodebuffer", compression: "DEFLATE" });
      }

      // Second pass: replace any {variable} tags left in the template (legacy syntax)
      {
        const zip2 = new PizZip(docxBuf);
        const xmlFiles2 = Object.keys(zip2.files).filter(f => f.startsWith("word/") && f.endsWith(".xml"));
        let changed = false;
        for (const fname of xmlFiles2) {
          const f = zip2.file(fname);
          if (!f) continue;
          let xml = f.asText();
          if (!xml.includes("{")) continue;
          for (const [key, val] of Object.entries(renderData)) {
            if (key === "payment_schedule") continue;
            const tag = `{${key}}`;
            if (xml.includes(tag)) {
              xml = xml.split(tag).join(String(val ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"));
              changed = true;
            }
          }
          if (changed) zip2.file(fname, xml);
        }
        if (changed) docxBuf = zip2.generate({ type: "nodebuffer", compression: "DEFLATE" });
      }

      // Fix font for contract_date: walk to the <w:r> containing the date and replace its rPr
      if (renderData.contract_date) {
        const zip4 = new PizZip(docxBuf);
        let docXml = zip4.file("word/document.xml")?.asText();
        if (docXml) {
          const dateVal = renderData.contract_date;
          const TNR = '<w:b/><w:bCs/><w:rFonts w:ascii="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/>';
          const needle = docXml.includes(`<w:t>${dateVal}</w:t>`) ? `<w:t>${dateVal}</w:t>`
                       : docXml.includes(`<w:t xml:space="preserve">${dateVal}</w:t>`) ? `<w:t xml:space="preserve">${dateVal}</w:t>`
                       : null;
          if (needle) {
            const tIdx = docXml.indexOf(needle);
            const rStart = docXml.lastIndexOf("<w:r>", tIdx);
            const rEnd = docXml.indexOf("</w:r>", tIdx) + "</w:r>".length;
            if (rStart >= 0 && rEnd > rStart) {
              const newRun = `<w:r><w:rPr>${TNR}</w:rPr>${needle}</w:r>`;
              docXml = docXml.slice(0, rStart) + newRun + docXml.slice(rEnd);
              zip4.file("word/document.xml", docXml);
              docxBuf = zip4.generate({ type: "nodebuffer", compression: "DEFLATE" });
            }
          }
        }
      }

      // Add cantSplit + pageBreakBefore + bold on values
      {
        const zip3 = new PizZip(docxBuf);
        let docXml = zip3.file("word/document.xml")?.asText();
        if (docXml) {
          // cantSplit on all table rows
          docXml = docXml.replace(/<w:trPr>/g, "<w:trPr><w:cantSplit/>");
          // Force page break before the EK-1 heading paragraph
          const marker = "EK-1";
          const mIdx = docXml.indexOf(marker);
          if (mIdx >= 0) {
            const pStart = Math.max(docXml.lastIndexOf("<w:p>", mIdx), docXml.lastIndexOf("<w:p ", mIdx));
            const pPrStart = docXml.indexOf("<w:pPr>", pStart);
            const pPrEnd = docXml.indexOf("</w:pPr>", pStart);
            if (pPrStart >= 0 && pPrEnd >= 0 && pPrStart < mIdx) {
              docXml = docXml.slice(0, pPrEnd) + "<w:pageBreakBefore/>" + docXml.slice(pPrEnd);
            } else {
              const pOpen = docXml.indexOf(">", pStart) + 1;
              docXml = docXml.slice(0, pOpen) + "<w:pPr><w:pageBreakBefore/></w:pPr>" + docXml.slice(pOpen);
            }
          }
          zip3.file("word/document.xml", docXml);
          docxBuf = zip3.generate({ type: "nodebuffer", compression: "DEFLATE" });
        }
      }

      docxBuf = fixGunSpacing(docxBuf);
      const docxPath = path.join(TMP_DIR, tmpId + ".docx");
      fs.writeFileSync(docxPath, docxBuf);
      const cInfo = db.prepare("INSERT INTO contracts (template_id, template_name, data, created_by, created_by_name) VALUES (?,?,?,?,?)")
        .run(templateId, row.name, JSON.stringify(data), req.user.id, req.user.name || req.user.email);
      if (returnWord) {
        finalizeContractDoc(cInfo.lastInsertRowid, "docx", docxBuf, data, req.user);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        res.setHeader("Content-Disposition", "attachment");
        return res.send(docxBuf);
      }
      const loProfile1 = path.join(TMP_DIR, `lo_profile_${tmpId}`);
      fs.mkdirSync(loProfile1, { recursive: true });
      try {
        execSync(`"${LIBREOFFICE}" --headless --norestore -env:UserInstallation="file:///${loProfile1.replace(/\\/g, "/")}" --convert-to pdf --outdir "${TMP_DIR}" "${docxPath}"`, { timeout: 60000 });
      } finally {
        fs.rmSync(loProfile1, { recursive: true, force: true });
      }
      const pdfPath = path.join(TMP_DIR, tmpId + ".pdf");
      if (!fs.existsSync(pdfPath)) throw new Error("PDF conversion failed");
      const pdfBuf = fs.readFileSync(pdfPath);
      fs.unlinkSync(docxPath);
      fs.unlinkSync(pdfPath);
      finalizeContractDoc(cInfo.lastInsertRowid, "pdf", pdfBuf, data, req.user);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", "attachment");
      return res.send(pdfBuf);
    } catch (e) {
      console.error("[contracts/generate docxtemplater]", e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── DOCX template path (legacy @@variable@@ templates) ────────────
  try {
    const zip = new PizZip(row.file);
    const xmlFiles = Object.keys(zip.files).filter(f => f.startsWith("word/") && f.endsWith(".xml") && !f.includes("theme") && !f.includes("settings"));

    // Format values for legacy templates
    const fmtLegacyDate = v => { const m = String(v ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v ?? ""); };
    const fmtLegacyNum = v => { const n = parseFloat(String(v ?? "").replace(/[^\d.]/g, "")); return (!v || isNaN(n)) ? String(v ?? "") : n.toLocaleString("tr-TR", { maximumFractionDigits: 0 }); };
    if (data.contract_date) data.contract_date = fmtLegacyDate(data.contract_date);
    for (const f of ["down_payment","down_payment_2","program2_fee","program2_fee_2","program3_fee","program3_fee_2"]) { if (data[f]) data[f] = fmtLegacyNum(data[f]); }

    // Format deadline values: add space between digit and letter (e.g. "60gün" → "60 gün")
    for (const key of ["sb1ddl","down_payment_deadline","success_bonus_2_deadline","program2_bonus_deadline","program2_bonus_2_deadline","program3_bonus_deadline","program3_bonus_2_deadline"]) {
      if (data[key]) {
        data[key] = String(data[key]).replace(/(\d)([^\d\s])/g, "$1 $2").trim();
        // Add trailing space if ends with digit so "60" + hardcoded "gün" in template → "60 gün"
        if (/\d$/.test(data[key])) data[key] = data[key] + " ";
      }
    }
    data.sb1ddl_2 = data.success_bonus_2_deadline;
    // Set vakifbank_clause: appended by migration 8 to the sb1ddl paragraph in the template
    const VAKIFBANK_SENTENCE = " Sağlanan fayda; projenin onaylandığı tarihte Vakıfbank’ ın ticari müşterilerine kullandırdığı 1 yıl vadeli ticari kredilerindeki tabela faiz oranı üzerinden, projenin toplam uygulama süresince hesaplanacak faiz miktarınca olacaktır.";
    const isFayda = (v) => (v || "").includes("sağlanan fayda");
    data.vakifbank_clause = (isFayda(data.success_bonus_type) || isFayda(data.success_bonus_type_2)) ? VAKIFBANK_SENTENCE : "";

    // Expand payment_schedule array → named variables (payment_date1, down_payment1, ...)
    {
      const schedule = data.payment_schedule || [];
      schedule.forEach((row, i) => {
        data[`payment_subject${i + 1}`] = row.subject === "other" ? (row.subjectCustom || "") : (row.subject || "Peşinat");
        data[`payment_date${i + 1}`]    = row.dateType === "text" ? (row.dateText || "") : (row.date || "");
        data[`down_payment${i + 1}`]    = row.amount || "";
      });
      // Clear unused slots up to 20
      for (let i = schedule.length + 1; i <= 20; i++) {
        data[`payment_subject${i}`] = "";
        data[`payment_date${i}`] = "";
        data[`down_payment${i}`] = "";
      }
    }

    // If Party 3 data provided, clone Party 2 blocks → Party 3 before variable replacement
    const hasParty3 = data.party3_name && String(data.party3_name).trim();
    if (hasParty3) {
      const docFile = zip.file("word/document.xml");
      if (docFile) {
        let docXml = mergeRuns(docFile.asText());
        // Try table rows first (party2 in a table)
        const hasTableParty2 = /<w:tr[ >][\s\S]*?@@party2_[\s\S]*?<\/w:tr>/.test(docXml);
        if (hasTableParty2) {
          docXml = docXml.replace(/<w:tr[ >][\s\S]*?<\/w:tr>/g, match =>
            match.includes("@@party2_") ? match + match.replace(/@@party2_/g, "@@party3_") : match
          );
        } else {
          docXml = docXml.replace(/<w:p[ >][\s\S]*?<\/w:p>/g, match =>
            match.includes("@@party2_") ? match + match.replace(/@@party2_/g, "@@party3_") : match
          );
        }
        zip.file("word/document.xml", docXml);
      }
    }

    // Build payment schedule table XML if needed
    const scheduleRows = (data.payment_schedule || []);
    const scheduleTableXml = scheduleRows.length > 0 ? buildScheduleTable(scheduleRows) : "";

    for (const fname of xmlFiles) {
      const xmlFile = zip.file(fname);
      if (!xmlFile) continue;
      let xml = replaceLegacyTagsAcrossRuns(xmlFile.asText(), data);

      // Replace @@payment_schedule@@ with table XML
      xml = replacePaymentSchedule(xml, scheduleTableXml);

      zip.file(fname, xml);
    }

    const docxBuf  = fixGunSpacing(zip.generate({ type: "nodebuffer", compression: "DEFLATE" }));
    const docxPath = path.join(TMP_DIR, tmpId + ".docx");
    fs.writeFileSync(docxPath, docxBuf);

    // Save contract record
    const cInfo = db.prepare("INSERT INTO contracts (template_id, template_name, data, created_by, created_by_name) VALUES (?,?,?,?,?)")
      .run(templateId, row.name, JSON.stringify(data), req.user.id, req.user.name || req.user.email);

    if (returnWord) {
      const buf = fs.readFileSync(docxPath);
      fs.unlinkSync(docxPath);
      finalizeContractDoc(cInfo.lastInsertRowid, "docx", buf, data, req.user);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      res.setHeader("Content-Disposition", "attachment");
      return res.send(buf);
    }

    // Convert to PDF with LibreOffice headless
    const loProfile2 = path.join(TMP_DIR, `lo_profile_${tmpId}`);
    fs.mkdirSync(loProfile2, { recursive: true });
    try {
      execSync(`"${LIBREOFFICE}" --headless --norestore -env:UserInstallation="file:///${loProfile2.replace(/\\/g, "/")}" --convert-to pdf --outdir "${TMP_DIR}" "${docxPath}"`, { timeout: 60000 });
    } finally {
      fs.rmSync(loProfile2, { recursive: true, force: true });
    }

    if (!fs.existsSync(pdfPath)) throw new Error("PDF conversion failed");

    const pdfBuf = fs.readFileSync(pdfPath);
    fs.unlinkSync(docxPath);
    fs.unlinkSync(pdfPath);

    finalizeContractDoc(cInfo.lastInsertRowid, "pdf", pdfBuf, data, req.user);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", "attachment");
    res.send(pdfBuf);
  } catch (e) {
    console.error("[contracts/generate]", e);
    res.status(500).json({ error: e.message });
  }
});

// ── Tax certificate (vergi levhası) PDF extraction ────────────────
// These GİB PDFs are text-based: name / tax office / address are real text,
// while the tax number is drawn only as a Code128 barcode. So we read the
// three text fields from the layout and decode the barcode for the number —
// no OCR, no ML service needed.
const pdfCanvasFactory = {
  create: (w, h) => { const c = createCanvas(Math.max(1, Math.ceil(w)), Math.max(1, Math.ceil(h))); return { canvas: c, context: c.getContext("2d") }; },
  reset:  (o, w, h) => { o.canvas.width = Math.max(1, Math.ceil(w)); o.canvas.height = Math.max(1, Math.ceil(h)); },
  destroy: (o) => { o.canvas.width = 0; o.canvas.height = 0; },
};

function parseVergiLevhasi(rawItems) {
  const U = s => (s || "").toLocaleUpperCase("tr-TR").replace(/\s+/g, " ").trim();
  const join = arr => (arr || []).sort((a, b) => (b.y - a.y) || (a.x - b.x)).map(i => i.str.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();

  // Orientation. GİB issues this document upright AND rotated a quarter turn.
  // Upright, the block's labels share a left edge and run down the page;
  // rotated, they share a baseline and run across it — so "below the label"
  // becomes "to the side of it" and every geometric rule inverts. Detect it
  // from the labels' own spread and rotate the coordinates, so everything
  // below only ever deals with the upright case.
  const LBL = [["adi", "ADI SOYADI"], ["tic", "ÜNVAN"], ["adr", "YERİ ADRES"], ["tur", "VERGİ TÜRÜ"], ["ana", "FAALİYET"]];
  const RBL = [["dai", "DAİRES"], ["kim", "VERGİ KİMLİK"], ["tck", "TC KİMLİK"], ["ise", "BAŞLAMA"]];
  let items = rawItems;
  // maps a point back from the upright working space to real PDF user space,
  // so a region located here can be cropped off the rendered page
  let inv = (x, y) => ({ x, y });
  {
    const anchors = LBL.map(([, t]) => rawItems.find(i => U(i.str).includes(t))).filter(Boolean);
    const sd = vs => { const m = vs.reduce((a, b) => a + b, 0) / vs.length; return Math.sqrt(vs.reduce((a, b) => a + (b - m) ** 2, 0) / vs.length); };
    if (anchors.length >= 2 && sd(anchors.map(a => a.x)) > sd(anchors.map(a => a.y))) {
      const ly = anchors.reduce((a, b) => a + b.y, 0) / anchors.length;
      const rest = rawItems.filter(i => Math.abs(i.y - ly) > 20);
      // values sit on whichever side of the label baseline carries the content
      const below = rest.filter(i => i.y > ly).length >= rest.filter(i => i.y < ly).length;
      items = rawItems.map(i => below ? { str: i.str, x: i.y, y: -i.x }
                                      : { str: i.str, x: -i.y, y: i.x });
      inv = below ? (x, y) => ({ x: -y, y: x })
                  : (x, y) => ({ x: y, y: -x });
    }
  }
  // GİB prints values in ALL CAPS; contracts want Title Case (Turkish locale).
  const titleTr = s => s.toLocaleLowerCase("tr-TR").replace(/(^|[\s\/])([a-zçğıiöşü])/g, (m, p, c) => p + c.toLocaleUpperCase("tr-TR"));

  // Columns are derived from where the labels actually sit, never from fixed
  // pixel bands. GİB issues this document both landscape (842x595) and
  // portrait (595x842); scale a landscape band down and the RIGHT column's
  // labels land inside the LEFT column's band, so the parser harvested labels
  // as if they were values and produced a company named
  // "Onay Kodu 03/12/2007 Tc Kimlik No İşe Başlama Tarihi" with every other
  // field empty. Anchoring on the labels makes orientation and scale irrelevant.
  const find = t => items.find(i => U(i.str).includes(t));
  const col = defs => defs.map(([k, t]) => { const it = find(t); return it ? { k, x: it.x, y: it.y } : null; }).filter(Boolean);

  const L = col(LBL);
  const R = col(RBL);
  if (!L.length) return { name: "", office: "", address: "", tckn: "" };

  const leftX = Math.min(...L.map(l => l.x));
  const rightX = R.length ? Math.min(...R.map(l => l.x)) : Infinity;
  const PAD = 20;

  // A value never shares its label's left edge, and never sits more than about
  // half a row away from it. That second rule is what keeps the yearly
  // matrah/tahakkuk table at the foot of the page out of the fields — it used
  // to be swept into whichever label happened to be nearest.
  const rowLimit = c => {
    const ys = c.map(l => l.y).sort((a, b) => b - a);
    const gaps = ys.slice(1).map((y, i) => ys[i] - y).filter(g => g > 0).sort((a, b) => a - b);
    return Math.max(12, (gaps.length ? gaps[Math.floor(gaps.length / 2)] : 40) * 0.6);
  };
  const bucket = (c, cand) => {
    const lim = rowLimit(c), out = {};
    for (const it of cand) {
      let best = null;
      for (const l of c) if (!best || Math.abs(l.y - it.y) < Math.abs(best.y - it.y)) best = l;
      if (best && Math.abs(best.y - it.y) <= lim) (out[best.k] ||= []).push(it);
    }
    return out;
  };

  let lb, rb;
  if (R.length && rightX - leftX > 60) {
    lb = bucket(L, items.filter(i => i.x > leftX + PAD && i.x < rightX - PAD));
    rb = bucket(R, items.filter(i => i.x > rightX + PAD));
  } else {
    // one stacked column: every label shares a left edge, so the only rule
    // left is "a value sits to the right of its label"
    const all = [...L, ...R];
    const b = bucket(all, items.filter(i => i.x > leftX + PAD));
    lb = b; rb = b;
  }

  const name = titleTr(join(lb.tic) || join(lb.adi));
  const address = titleTr(join(lb.adr));
  // GİB prints just the office name (e.g. "AKSU"); contracts want it title-cased
  // with the "Vergi Dairesi" suffix, e.g. "Aksu Vergi Dairesi".
  let office = join(rb.dai);
  if (office) {
    // Case-fold in Turkish before testing: JS's /i/ flag uses SIMPLE case
    // folding, under which "İ" (U+0130) does not fold to "i", so a plain
    // /vergi dairesi/i never matches GİB's all-caps "VERGİ DAİRESİ" and the
    // suffix got appended twice — "Yıldırım Vergi Dairesi Müd. Vergi Dairesi".
    const lower = office.toLocaleLowerCase("tr-TR");
    // GİB prints the full office style ("… VERGİ DAİRESİ MÜD."); contracts use
    // the short form, matching the seeded party records.
    office = titleTr(office).replace(/\s*(Müd\.?|Müdürlüğü)\s*$/i, "").trim();
    if (!/vergi\s*dairesi/.test(lower)) office += " Vergi Dairesi";
  }
  // A şahıs firması has no vergi kimlik no — its TC kimlik IS the tax number,
  // and it is 11 digits where a company's is 10.
  const tckn = (join(rb.tck).match(/\b\d{11}\b/) || [""])[0];

  // Where the vergi kimlik no BELONGS, in real PDF coordinates. On some levhas
  // that cell holds no text at all — the number is a barcode plus vector-drawn
  // digits — so this box is what the OCR fallback crops. Locating it from the
  // label beats scanning the page, which is full of other numbers (years,
  // matrah and tahakkuk amounts, the issue date).
  let vknBox = null;
  const kim = R.find(l => l.k === "kim");
  if (kim && rightX !== Infinity) {
    const lim = rowLimit(R) * 1.5;
    const cs = [[rightX + PAD, kim.y - lim], [rightX + PAD, kim.y + lim],
                [rightX + PAD + 300, kim.y - lim], [rightX + PAD + 300, kim.y + lim]]
      .map(([x, y]) => inv(x, y));
    vknBox = { x0: Math.min(...cs.map(p => p.x)), y0: Math.min(...cs.map(p => p.y)),
               x1: Math.max(...cs.map(p => p.x)), y1: Math.max(...cs.map(p => p.y)) };
  }

  return { name, office, address, tckn, vknBox };
}

async function extractVergiLevhasi(pdfBuffer) {
  const data = new Uint8Array(pdfBuffer);
  const doc = await pdfjsLib.getDocument({ data, useSystemFonts: true, verbosity: 0, canvasFactory: pdfCanvasFactory }).promise;
  try {
    const page = await doc.getPage(1);

    const tc = await page.getTextContent();
    const items = tc.items.map(i => ({ str: i.str, x: Math.round(i.transform[4]), y: Math.round(i.transform[5]) })).filter(i => i.str.trim());
    const { name, office, address, tckn, vknBox } = parseVergiLevhasi(items);

    // Tax number: decode the Code128 barcode from a rendered image
    let taxNo = "";
    try {
      const vp = page.getViewport({ scale: 3.5 });
      const { canvas, context } = pdfCanvasFactory.create(vp.width, vp.height);
      await page.render({ canvasContext: context, viewport: vp, canvasFactory: pdfCanvasFactory }).promise;
      const png = canvas.toBuffer("image/png");
      const results = await readBarcodes(new Blob([png]), { tryHarder: true, formats: ["Code128"] });
      taxNo = results.map(r => r.text).find(t => /^\d{10}$/.test(t)) || "";
    } catch (e) { console.warn("[pdf-tax] barcode decode failed:", e.message); }
    // Fallback: a plain 10-digit number in the text, if the barcode didn't decode
    if (!taxNo) { const m = items.map(i => i.str).join(" ").match(/\b\d{10}\b/); if (m) taxNo = m[0]; }

    // Last resort before giving up: read the digits printed under the barcode.
    // Some levhas carry the number ONLY as ink — a barcode whose data region is
    // 74 modules, which is not a whole number of 11-module Code128 symbols, so
    // no reader will ever decode it, plus vector-drawn digits that are not text
    // anywhere in the file. OCR is scoped to the vergi-kimlik-no cell rather
    // than the page, because the page is full of other numbers (the issue date,
    // the years, the matrah and tahakkuk amounts).
    if (!taxNo && vknBox) {
      try {
        const vp2 = page.getViewport({ scale: 5 });
        const { canvas: full, context: fc } = pdfCanvasFactory.create(vp2.width, vp2.height);
        fc.fillStyle = "#fff"; fc.fillRect(0, 0, vp2.width, vp2.height);
        await page.render({ canvasContext: fc, viewport: vp2, canvasFactory: pdfCanvasFactory }).promise;
        const a = vp2.convertToViewportPoint(vknBox.x0, vknBox.y0);
        const b = vp2.convertToViewportPoint(vknBox.x1, vknBox.y1);
        const cx = Math.max(0, Math.min(a[0], b[0])), cy = Math.max(0, Math.min(a[1], b[1]));
        const cw = Math.min(vp2.width - cx, Math.abs(b[0] - a[0]));
        const ch = Math.min(vp2.height - cy, Math.abs(b[1] - a[1]));
        if (cw > 20 && ch > 20) {
          const PAD = 40;
          const crop = createCanvas(cw + PAD * 2, ch + PAD * 2);
          const cc = crop.getContext("2d");
          cc.fillStyle = "#fff"; cc.fillRect(0, 0, crop.width, crop.height);
          cc.drawImage(full, cx, cy, cw, ch, PAD, PAD, cw, ch);
          const worker = await createWorker("eng");
          try {
            await worker.setParameters({ tessedit_char_whitelist: "0123456789" });
            const { data: r } = await worker.recognize(crop.toBuffer("image/png"));
            // exactly ten digits or nothing — a partial read is worse than a
            // blank field, because nobody re-checks a filled one
            const hit = (r.text.match(/\d{10,}/g) || []).find(t => t.length === 10);
            if (hit) { taxNo = hit; console.log("[pdf-tax] tax number read by OCR"); }
          } finally { await worker.terminate(); }
        }
      } catch (e) { console.warn("[pdf-tax] OCR fallback failed:", e.message); }
    }

    // The only number a şahıs firması has: the TC kimlik no, read from its own
    // labelled cell rather than by scanning the page.
    if (!taxNo) taxNo = tckn;

    return { party2_name: name, party2_tax_office: office, party2_tax_no: taxNo, party2_address: address };
  } finally {
    await doc.destroy();
  }
}

// POST /contracts/pdf-tax — extract Party fields from a vergi levhası PDF
app.post("/contracts/pdf-tax", authenticate, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No PDF provided" });
  try {
    const fields = await extractVergiLevhasi(req.file.buffer);
    res.json({ ok: true, fields });
  } catch (e) {
    console.error("[pdf-tax]", e);
    res.status(500).json({ error: "Could not read the PDF. Make sure it is a GİB vergi levhası PDF." });
  }
});

// Shared core for the "Fill Odoo" feature: resolve the matching res.partner and
// write ONLY the Odoo fields that are currently EMPTY (never overwrites). Used
// by both the PDF path (vergi levhası) and the manual path (form values).
// Returns a plain result object: {disabled|notFound|ambiguous} on failure to
// resolve, or {ok, partner, matchedBy, filled, skipped} on success.
async function fillOdooCompany({ partnerId, name, taxNo, office, address, phone, email, who, source }) {
  name = (name || "").trim(); taxNo = (taxNo || "").trim();
  office = (office || "").trim(); address = (address || "").trim();
  phone = (phone || "").trim(); email = (email || "").trim();

  let matchedBy = "";
  if (partnerId) {
    // explicit partner (came from 🔍 Search) — trust it, no name/tax lookup
    matchedBy = "id";
  } else {
    const found = await findOdooPartner({ name, taxNo });
    if (found.disabled) return { disabled: true };   // creds missing
    const ids = found.ids;
    matchedBy = found.matchedBy;
    if (!ids.length) return { notFound: true };
    // A tax-number hit is exact; a name/core hit with several candidates must
    // be disambiguated by the user rather than guessed at.
    if (matchedBy !== "vat" && ids.length > 1) {
      const cands = await odooExec("res.partner", "read", [ids, ["id", "name", "vat", "city"]]);
      return { ambiguous: true, candidates: cands };
    }
    partnerId = ids[0];
  }

  const curArr = await odooExec("res.partner", "read", [[partnerId], ["name", "vat", "x_tax_office", "street", "phone", "email", "city"]]);
  if (curArr === null) return { disabled: true };
  if (!curArr.length) return { notFound: true };
  const cur = curArr[0];

  const empty = v => v === false || v === undefined || v === null || String(v).trim() === "";
  const plan = [
    { key: "vat",          label: "Vergi No",      value: taxNo },
    { key: "x_tax_office", label: "Vergi Dairesi", value: office },
    { key: "street",       label: "Adres",         value: address },
    { key: "phone",        label: "Telefon",       value: phone },
    { key: "email",        label: "E-posta",       value: email },
  ];
  const write = {}, filled = [], skipped = [];
  for (const f of plan) {
    if (!f.value) continue;                          // nothing supplied for this field
    if (empty(cur[f.key])) { write[f.key] = f.value; filled.push(f.label); }
    else skipped.push(f.label);                      // Odoo already has a value → leave it
  }
  if (Object.keys(write).length) {
    await odooExec("res.partner", "write", [[partnerId], write]);
    const w = String(who || "Bir kullanıcı").replace(/</g, "&lt;");
    const body = `<p>✍️ <b>${w}</b> ${source || "formdan"} eksik firma bilgilerini güncelledi: ${filled.join(", ")}.</p>`;
    try { await odooPostHtmlNote(partnerId, body); } catch {}
  }
  return { ok: true, partner: { id: partnerId, name: cur.name }, matchedBy, filled, skipped };
}

// POST /odoo/fill-company — read a vergi levhası PDF, find the matching company
// in Odoo (by tax number first, then name), and fill ONLY the fields that are
// currently empty in Odoo. Never overwrites existing Odoo data. Also returns the
// extracted fields so the form can be filled in the same click.
app.post("/odoo/fill-company", authenticate, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No PDF provided" });
  let fields;
  try {
    fields = await extractVergiLevhasi(req.file.buffer);
  } catch (e) {
    console.error("[odoo/fill-company] extract", e);
    return res.status(500).json({ error: "Could not read the PDF. Make sure it is a GİB vergi levhası PDF." });
  }
  try {
    const r = await fillOdooCompany({
      name: fields.party2_name, taxNo: fields.party2_tax_no,
      office: fields.party2_tax_office, address: fields.party2_address,
      who: req.user?.name || req.user?.email, source: "vergi levhasından",
    });
    res.json({ ...r, ok: !!r.ok, fields });          // always echo fields so the form fills
  } catch (e) {
    console.error("[odoo/fill-company]", e);
    res.status(502).json({ ok: false, error: "Odoo update failed", fields });
  }
});

// POST /odoo/fill-company-manual — same fill-empty-only behaviour, but the values
// come from the form (typed by hand after a 🔍 Search) instead of a PDF. Body is
// JSON: { odoo_partner_id?, name, tax_no, tax_office, address, phone, email }.
app.post("/odoo/fill-company-manual", authenticate, async (req, res) => {
  const b = req.body || {};
  const partnerId = Number(b.odoo_partner_id) || null;
  const name = (b.name || "").trim();
  if (!partnerId && !name && !(b.tax_no || "").trim())
    return res.status(400).json({ ok: false, error: "No company selected" });
  try {
    const r = await fillOdooCompany({
      partnerId, name, taxNo: b.tax_no, office: b.tax_office,
      address: b.address, phone: b.phone, email: b.email,
      who: req.user?.name || req.user?.email, source: "formdan",
    });
    res.json({ ...r, ok: !!r.ok });
  } catch (e) {
    console.error("[odoo/fill-company-manual]", e);
    res.status(502).json({ ok: false, error: "Odoo update failed" });
  }
});

// POST /report/push-prep-now — force-recompute today's proposal/contract prep
// counts and push them to Odoo now (for testing the 18:30 report section).
app.post("/report/push-prep-now", authenticate, async (req, res) => {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Admin only" });
  const dateStr = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
  const prep = computeDailyPrep(dateStr);
  const pushed = await pushDailyPrepToOdoo();
  res.json({ ok: true, date: dateStr, pushedToOdoo: pushed !== null, ...prep });
});

// POST /contracts/ocr — extract text from tax certificate image via local EasyOCR
app.post("/contracts/ocr", authenticate, upload.single("image"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No image provided" });
  try {
    const form = new FormData();
    const blob = new Blob([req.file.buffer], { type: req.file.mimetype });
    form.append("file", blob, req.file.originalname || "image.jpg");
    const mlRes = await fetch("http://localhost:8000/ocr", { method: "POST", body: form });
    if (!mlRes.ok) {
      const err = await mlRes.json().catch(() => ({}));
      return res.status(500).json({ error: err.detail || "OCR service error" });
    }
    res.json(await mlRes.json());
  } catch (e) {
    res.status(500).json({ error: "OCR service unavailable. Make sure the ML service is running." });
  }
});

// GET /contracts/history
app.get("/contracts/history", authenticate, (req, res) => {
  const rows = db.prepare("SELECT id, template_name, data, created_by_name, created_at FROM contracts ORDER BY created_at DESC LIMIT 50").all();
  res.json(rows.map(r => ({ ...r, data: JSON.parse(r.data) })));
});

// GET /contracts/report — aggregated reporting with date + preparer filters
app.get("/contracts/report", authenticate, (req, res) => {
  const { date_from, date_to, prepared_by } = req.query;
  const isAdmin = req.user?.role === "admin";
  let where = "WHERE 1=1";
  const params = [];
  if (date_from) { where += " AND date(created_at) >= date(?)"; params.push(date_from); }
  if (date_to)   { where += " AND date(created_at) <= date(?)"; params.push(date_to); }
  // Visibility: admins (Esra) see everyone and may filter by preparer; everyone
  // else is hard-locked to their own contracts, whatever the query param says.
  if (isAdmin) {
    if (prepared_by) { where += " AND created_by_name = ?"; params.push(prepared_by); }
  } else {
    where += " AND created_by_name = ?"; params.push(req.user.name);
  }

  const rows = db.prepare(
    `SELECT id, template_id, template_name, data, created_by_name, created_at, stored_file FROM contracts ${where} ORDER BY created_at DESC`
  ).all(...params);

  // Ordered @@variable@@ list per template so the report can show EVERY fillable
  // field (blank ones shown as "-"), not just the value/party we compute.
  const tplVars = {};
  for (const t of db.prepare("SELECT id, variables FROM contract_templates").all()) {
    try { tplVars[t.id] = JSON.parse(t.variables) || []; } catch { tplVars[t.id] = []; }
  }
  const humanize = k => String(k).replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());

  const parsed = rows.map(r => {
    const d = JSON.parse(r.data);
    const raw = String(d.down_payment || "0").replace(/[^\d.,]/g, "").replace(/\./g, "").replace(",", ".");
    const value = parseFloat(raw) || 0;
    // Ordered union: template's declared vars first, then any extra data keys.
    const order = [...(tplVars[r.template_id] || [])];
    for (const k of Object.keys(d)) if (!order.includes(k)) order.push(k);
    // Hide internal plumbing (record ids, iban, the installment array) — keep
    // every human-entered field, blanks included (rendered as "-" on the client).
    const HIDE = new Set(["payment_schedule", "iban"]);
    const fields = order
      .filter(k => !HIDE.has(k) && !/_id$/.test(k))
      .map(k => {
        let v = d[k];
        if (Array.isArray(v)) v = v.length ? `${v.length} row(s)` : "";
        return { key: k, label: humanize(k), value: (v ?? "").toString().trim() };
      });
    return { id: r.id, template_name: r.template_name, prepared_by: r.created_by_name, prepared_for: d.party2_name || "", value, created_at: r.created_at, has_file: !!r.stored_file, fields };
  });

  // Group by template_name + prepared_by
  const groups = {};
  parsed.forEach(c => {
    const key = `${c.template_name}|||${c.prepared_by}`;
    if (!groups[key]) groups[key] = { template_name: c.template_name, prepared_by: c.prepared_by, count: 0, total_value: 0, contracts: [] };
    groups[key].count++;
    groups[key].total_value += c.value;
    groups[key].contracts.push(c);
  });

  const preparers = isAdmin
    ? [...new Set(db.prepare("SELECT DISTINCT created_by_name FROM contracts WHERE created_by_name IS NOT NULL").all().map(r => r.created_by_name))].sort()
    : [req.user.name];

  res.json({ groups: Object.values(groups), total_count: parsed.length, total_value: parsed.reduce((s, c) => s + c.value, 0), preparers, is_admin: isAdmin });
});

// GET /pricing/report — Fiyat Teklifi (price-quote) history. Same date/preparer
// filters and visibility rules as /contracts/report: admins (Esra) see every
// preparer, everyone else is hard-locked to their own quotes.
app.get("/pricing/report", authenticate, (req, res) => {
  const { date_from, date_to, prepared_by } = req.query;
  const isAdmin = req.user?.role === "admin";
  let where = "WHERE 1=1";
  const params = [];
  if (date_from) { where += " AND date(created_at) >= date(?)"; params.push(date_from); }
  if (date_to)   { where += " AND date(created_at) <= date(?)"; params.push(date_to); }
  if (isAdmin) {
    if (prepared_by) { where += " AND created_by_name = ?"; params.push(prepared_by); }
  } else {
    where += " AND created_by_name = ?"; params.push(req.user.name);
  }

  const rows = db.prepare(
    `SELECT id, mode, client_name, program_name, data, created_by_name, created_at, stored_file FROM price_quotes ${where} ORDER BY created_at DESC`
  ).all(...params);

  const num = v => {
    const raw = String(v ?? "").replace(/[^\d.,]/g, "").replace(/\./g, "").replace(",", ".");
    return parseFloat(raw) || 0;
  };

  const quotes = rows.map(r => {
    let d = {};
    try { d = JSON.parse(r.data); } catch {}
    const opts = Array.isArray(d.opt) ? d.opt : [];
    const progs = Array.isArray(d.programs) ? d.programs : [];
    // Headline value = first option's down payment (quote) / first program fee.
    const value = r.mode === "program" ? num(progs[0]?.fee) : num(opts[0]?.dp);
    // One-line summary of the options/programs entered at creation.
    const summary = r.mode === "program"
      ? progs.filter(p => p && p.name).map(p => `${p.name}${p.fee ? " — " + p.fee : ""}`).join("  |  ")
      : opts.filter(o => o && (o.title || o.dp)).map(o => `${o.title || "Seçenek"}${o.dp ? " — " + o.dp : ""}`).join("  |  ");
    return {
      id: r.id,
      mode: r.mode,
      client_name: r.client_name || d.client_name || d.party2_name || "",
      program_name: r.program_name || "",
      options_count: r.mode === "program" ? progs.length : opts.length,
      summary,
      note: d.gen_note || d.notes || "",
      prepared_by: r.created_by_name || "",
      value,
      created_at: r.created_at,
      has_file: !!r.stored_file,
      // Full captured payload so the history can show every fillable field
      // (options, success fees, notes, discount, programs) — "-" when blank.
      data: d,
    };
  });

  const preparers = isAdmin
    ? [...new Set(db.prepare("SELECT DISTINCT created_by_name FROM price_quotes WHERE created_by_name IS NOT NULL").all().map(r => r.created_by_name))].sort()
    : [req.user.name];

  res.json({
    quotes,
    total_count: quotes.length,
    total_value: quotes.reduce((s, q) => s + q.value, 0),
    preparers,
    is_admin: isAdmin,
  });
});

// GET /pricing/file/:id, /contracts/file/:id — download the stored copy of a
// generated document. Same visibility as the reports: admins get any, everyone
// else only their own.
function serveStored(table) {
  return (req, res) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(req.params.id);
    if (!row || !row.stored_file) return res.status(404).json({ error: "No stored file" });
    if (req.user?.role !== "admin" && row.created_by_name !== req.user?.name)
      return res.status(403).json({ error: "Forbidden" });
    const fp = path.resolve(STORAGE_DIR, row.stored_file);
    if (table === "contracts" && /\.docx$/i.test(row.stored_file) && req.user?.role !== "admin")
      return res.status(403).json({ error: "Word files are restricted to admins." });
    if (!fs.existsSync(fp)) return res.status(404).json({ error: "File missing on server" });

    // Rebuild the ORIGINAL filename the user got at generation time, then prefix
    // the officer who created it (e.g. "Ziynet_ABC_Ltd_KOSGEB.pdf"). Turkish
    // chars survive via RFC 5987 filename* (with an ASCII filename= fallback,
    // since HTTP headers are Latin-1 only).
    const ext = path.extname(row.stored_file) || ".pdf";
    let base = "";
    if (table === "price_quotes") {
      // quote & program both used: [company, program].join("_")
      const company = (row.client_name || "").trim();
      const program = (row.program_name || "").replace(/^Fiyat Teklifi[^_]*_/i, "").trim();
      base = [company, program].filter(Boolean).join("_");
    } else {
      // contract used: [first 2 words of party2_name, "Sözleşme", template].join("_")
      let party2 = "";
      try { party2 = (JSON.parse(row.data || "{}").party2_name || "").trim(); } catch {}
      const party2Words = party2.split(/\s+/).filter(Boolean).slice(0, 2).join("_");
      base = [party2Words, "Sözleşme", row.template_name].filter(Boolean).join("_");
    }
    const officer = (row.created_by_name || "").trim();
    let name = [officer, base].filter(Boolean).join("_")
      .replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, "_");
    if (!name) name = path.basename(row.stored_file, ext);
    const full = name + ext;
    const asciiName = full.normalize("NFKD").replace(/[^\x20-\x7E]/g, "") || `download${ext}`;
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(full)}`
    );
    return res.sendFile(fp);
  };
}
app.get("/pricing/file/:id",   authenticate, serveStored("price_quotes"));
app.get("/contracts/file/:id", authenticate, serveStored("contracts"));

// ── Helpers ───────────────────────────────────────────────────────

function mergeRuns(xml) {
  // Merge adjacent <w:r> runs within the same <w:p> so @@var@@ isn't split
  return xml.replace(/(<\/w:t>)(<\/w:r>)(<w:r(?:\s[^>]*)?>(?:<w:rPr>[^]*?<\/w:rPr>)?<w:t(?:\s[^>]*)?>)/g, (_, close_t, close_r, open_next) => {
    return close_t.replace("</w:t>", "") + close_r + open_next;
  }).replace(/<\/w:t><w:t[^>]*>/g, "");
}

// Replace @@var@@ tags in XML even when split across multiple runs / proofErr markers
function replaceLegacyTagsAcrossRuns(xml, data) {
  // Remove spell-check markers — safe, they only affect UI not content
  xml = xml.replace(/<w:proofErr[^>]*\/>/g, "");

  for (const [key, val] of Object.entries(data)) {
    if (key === "payment_schedule") continue;
    const escaped = String(val ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");

    let found = true;
    while (found) {
      found = false;
      // Re-extract <w:t> regions each pass (XML changes each iteration)
      const regions = [];
      const tRe = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
      let m;
      while ((m = tRe.exec(xml)) !== null) {
        const openEnd = xml.indexOf(">", m.index) + 1;
        regions.push({ xmlTextStart: openEnd, xmlTextEnd: m.index + m[0].length - 6, text: m[1] });
      }

      const plain = regions.map(r => r.text).join("");
      const re = new RegExp(`@@\\s*${key}\\s*@@`);
      const hit = re.exec(plain);
      if (!hit) break;

      const patStart = hit.index, patEnd = hit.index + hit[0].length;
      let cum = 0, startR = -1, endR = -1, startOff = 0, endOff = 0;
      for (let i = 0; i < regions.length; i++) {
        const next = cum + regions[i].text.length;
        if (startR < 0 && patStart < next) { startR = i; startOff = patStart - cum; }
        if (endR < 0 && patEnd <= next)    { endR = i;   endOff = patEnd - cum; break; }
        cum = next;
      }
      if (startR < 0 || endR < 0) break;

      const xmlStart = regions[startR].xmlTextStart + startOff;
      const xmlEnd   = regions[endR].xmlTextStart   + endOff;
      xml = xml.slice(0, xmlStart) + escaped + xml.slice(xmlEnd);
      found = true;
    }
  }
  return xml;
}

function buildScheduleTable(rows) {
  const b = `w:val="single" w:sz="4" w:space="0" w:color="000000"`;
  const tblBorders = `<w:tblBorders><w:top ${b}/><w:left ${b}/><w:bottom ${b}/><w:right ${b}/><w:insideH ${b}/><w:insideV ${b}/></w:tblBorders>`;
  const tcBorders = `<w:tcBorders><w:top ${b}/><w:left ${b}/><w:bottom ${b}/><w:right ${b}/></w:tcBorders>`;
  const font = `<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>`;
  const tc = (w, text, bold = false) =>
    `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${tcBorders}</w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${font}${bold ? "<w:b/>" : ""}</w:rPr><w:t>${escapeXml(text)}</w:t></w:r></w:p></w:tc>`;
  const headerRow = `<w:tr>${tc(2880,"ÖDEME KONUSU",true)}${tc(2880,"ÖDEME VADESİ",true)}${tc(2880,"ÖDENECEK MEBLAĞ",true)}</w:tr>`;
  const dataRows = rows.map(r => {
    const subject = r.subject === "other" ? (r.subjectCustom || "") : (r.subject || "Hizmet Başlangıç Ücreti");
    const rawDate = r.dateType === "text" ? (r.dateText || "") : (r.date || "");
    const dm = rawDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const date = dm ? `${dm[3]}/${dm[2]}/${dm[1]}` : rawDate;
    const rawAmt = String(r.amount || "").replace(/[^\d.,]/g, "").replace(",", ".");
    const n = parseFloat(rawAmt);
    const amount = (!rawAmt || isNaN(n)) ? (r.amount || "") : n.toLocaleString("tr-TR", { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + " TL+KDV";
    return `<w:tr>${tc(2880, subject)}${tc(2880, date)}${tc(2880, amount)}</w:tr>`;
  }).join("");
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>${tblBorders}<w:tblW w:w="8640" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>${headerRow}${dataRows}</w:tbl>`;
}

function fixGunSpacing(buf) {
  try {
    const zip = new PizZip(buf);
    let changed = false;
    for (const fname of Object.keys(zip.files).filter(f => f.startsWith("word/") && f.endsWith(".xml"))) {
      const f = zip.file(fname);
      if (!f) continue;
      let xml = f.asText();
      let fixed = xml.replace(/<w:t([^>]*)>([\s\S]*?)<\/w:t>/g, (m, attrs, content) => {
        const c2 = content.replace(/(\d)(gün)/gi, "$1 $2");
        return c2 !== content ? `<w:t${attrs}>${c2}</w:t>` : m;
      });
      fixed = fixed.replace(/(\d)(<\/w:t>[\s\S]{0,500}?<w:t(?:[^>]*)?>)(gün)/gi,
        (_, digit, middle, gun) => digit + " " + middle + gun);
      if (fixed !== xml) { zip.file(fname, fixed); changed = true; }
    }
    return changed ? zip.generate({ type: "nodebuffer", compression: "DEFLATE" }) : buf;
  } catch { return buf; }
}

function escapeXml(s) {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

// Word can split a typed tag across runs (e.g. a spell-check region wraps the
// inner word), so "@@payment_schedule@@" may live in three separate <w:t>
// elements. Reassemble it into one contiguous marker before matching.
function consolidatePaymentScheduleTag(xml) {
  if (xml.includes("@@payment_schedule@@")) return xml;
  const clean = xml.replace(/<w:proofErr[^>]*\/>/g, "");
  const regions = [];
  const tRe = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
  let m;
  while ((m = tRe.exec(clean)) !== null) {
    const openEnd = clean.indexOf(">", m.index) + 1;
    regions.push({ start: openEnd, text: m[1] });
  }
  const plain = regions.map(r => r.text).join("");
  const TAG = "@@payment_schedule@@";
  const idx = plain.indexOf(TAG);
  if (idx < 0) return xml; // genuinely absent
  const patEnd = idx + TAG.length;
  let cum = 0, sR = -1, eR = -1, sOff = 0, eOff = 0;
  for (let i = 0; i < regions.length; i++) {
    const next = cum + regions[i].text.length;
    if (sR < 0 && idx < next) { sR = i; sOff = idx - cum; }
    if (eR < 0 && patEnd <= next) { eR = i; eOff = patEnd - cum; break; }
    cum = next;
  }
  if (sR < 0 || eR < 0) return xml;
  const xmlStart = regions[sR].start + sOff;
  const xmlEnd   = regions[eR].start + eOff;
  return clean.slice(0, xmlStart) + TAG + clean.slice(xmlEnd);
}

function replacePaymentSchedule(xml, scheduleXml) {
  xml = consolidatePaymentScheduleTag(xml);
  if (!xml.includes("@@payment_schedule@@")) return xml;
  const paraRe = /<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?@@payment_schedule@@(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/;
  if (paraRe.test(xml)) return xml.replace(paraRe, scheduleXml || "");
  return xml.split("@@payment_schedule@@").join(scheduleXml || "");
}



// ── CANVA HELPERS ─────────────────────────────────────────────────

function getCanvaConfig() {
  const rows = db.prepare("SELECT key, value FROM canva_config").all();
  const db_cfg = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return {
    ...db_cfg,
    client_id:     process.env.CANVA_CLIENT_ID     || db_cfg.client_id     || "",
    client_secret: process.env.CANVA_CLIENT_SECRET || db_cfg.client_secret || "",
  };
}

// Canva's API is intermittently unreachable from this server (transient
// "fetch failed" at the network layer). Retry network-level failures a few
// times; HTTP responses (even errors) return immediately.
// Node reports every network failure as the same useless "fetch failed"; the
// real reason (ENOTFOUND, ECONNRESET, UND_ERR_CONNECT_TIMEOUT, a TLS error…)
// is on err.cause. Surface it, and say which host failed — without this a
// failure is indistinguishable from any other and costs an afternoon.
function netReason(e) {
  const c = e?.cause;
  return c?.code || c?.message || e?.message || String(e);
}

async function fetchRetry(url, opts, tries = 6) {
  let lastErr;
  const host = (() => { try { return new URL(url).host; } catch { return url; } })();
  for (let i = 0; i < tries; i++) {
    try { return await fetch(url, opts); }
    catch (e) {
      lastErr = e;
      console.warn(`[canva fetch] ${host} attempt ${i + 1}/${tries}: ${netReason(e)}`);
      if (i < tries - 1) await new Promise(r => setTimeout(r, Math.min(800 * (i + 1), 4000)));
    }
  }
  lastErr.message = `${lastErr.message} (${host}: ${netReason(lastErr)})`;
  throw lastErr;
}

async function refreshCanvaToken(cfg) {
  const resp = await fetchRetry("https://api.canva.com/rest/v1/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: cfg.refresh_token,
      client_id: cfg.client_id,
      client_secret: cfg.client_secret,
    })
  });
  const data = await resp.json();
  if (!data.access_token) throw new Error("Canva token refresh failed: " + JSON.stringify(data));
  const set = db.prepare("INSERT OR REPLACE INTO canva_config (key, value) VALUES (?, ?)");
  set.run("access_token", data.access_token);
  set.run("token_expires_at", String(Date.now() + (data.expires_in || 3600) * 1000));
  if (data.refresh_token) set.run("refresh_token", data.refresh_token);
  return data.access_token;
}

async function getValidCanvaToken() {
  const cfg = getCanvaConfig();
  if (!cfg.access_token) throw new Error("Canva not connected. Please authorize via Settings → Canva.");
  const expires = parseInt(cfg.token_expires_at || "0");
  if (Date.now() > expires - 60000) return await refreshCanvaToken(cfg);
  return cfg.access_token;
}

async function exportCanvaDesignAsPdf(canvaDesignId, token) {
  const createResp = await fetchRetry("https://api.canva.com/rest/v1/exports", {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ design_id: canvaDesignId, format: { type: "pdf", export_quality: "regular" } })
  });
  if (!createResp.ok) throw new Error("Canva export request failed: " + createResp.status);
  const createData = await createResp.json();
  const exportId = createData.job?.id;
  if (!exportId) throw new Error("No export job ID from Canva: " + JSON.stringify(createData));

  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const pollResp = await fetchRetry(`https://api.canva.com/rest/v1/exports/${exportId}`, {
      headers: { "Authorization": `Bearer ${token}` }
    });
    const pollData = await pollResp.json();
    const job = pollData.job;
    if (job?.status === "success") {
      const url = job.urls?.[0];
      if (!url) throw new Error("No download URL in Canva export result");
      const fileResp = await fetchRetry(url);
      return Buffer.from(await fileResp.arrayBuffer());
    }
    if (job?.status === "failed") throw new Error("Canva export job failed");
  }
  throw new Error("Canva export timed out after 60 seconds");
}

function buildContractSlideHtml(data, theme = {}) {
  const accent = theme.accent_color || "#2563eb";
  const dark   = theme.dark_color   || "#1a2e47";
  // derive a slightly lighter shade for the gradient end
  const esc = s => String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const programs = [
    data.program_name  ? { name: data.program_name,  fee: data.down_payment, bonus: data.success_bonus } : null,
    data.program2_name ? { name: data.program2_name, fee: data.program2_fee,  bonus: data.program2_bonus } : null,
    data.program3_name ? { name: data.program3_name, fee: data.program3_fee,  bonus: data.program3_bonus } : null,
  ].filter(Boolean);
  const progCards = programs.map(p => `
    <div class="card">
      <div class="card-title">${esc(p.name)}</div>
      ${p.fee   ? `<div class="card-row"><span class="card-label">Service Fee</span><span class="card-val">${esc(p.fee)}</span></div>` : ""}
      ${p.bonus ? `<div class="card-row"><span class="card-label">Success Bonus</span><span class="card-val">${esc(p.bonus)}%</span></div>` : ""}
    </div>`).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{width:338.67mm;height:190.5mm;font-family:'Segoe UI',Arial,sans-serif;display:flex;flex-direction:column;background:#fff;overflow:hidden}
  .top{padding:32px 44px 24px;flex:1}
  .subtitle{font-size:10px;font-weight:700;color:${accent};text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px}
  .client{font-size:26px;font-weight:800;color:${dark};margin-bottom:4px}
  .date{font-size:12px;color:#8899b0;margin-bottom:24px}
  .bottom{background:linear-gradient(135deg,${dark} 0%,${accent} 100%);padding:26px 44px;display:flex;gap:20px;align-items:stretch}
  .card{flex:1;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.2);border-radius:10px;padding:16px 18px}
  .card-title{font-size:13px;font-weight:700;color:#fff;margin-bottom:10px;border-bottom:1px solid rgba(255,255,255,.2);padding-bottom:8px}
  .card-row{display:flex;justify-content:space-between;align-items:center;margin-top:6px}
  .card-label{font-size:10px;color:rgba(255,255,255,.65);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
  .card-val{font-size:13px;font-weight:700;color:#fff}
  .notes-box{flex:1;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.15);border-radius:10px;padding:16px 18px}
  .notes-label{font-size:10px;font-weight:700;color:rgba(255,255,255,.55);text-transform:uppercase;letter-spacing:.06em;margin-bottom:8px}
  .notes-text{font-size:12px;color:rgba(255,255,255,.85);line-height:1.5}
</style></head><body>
  <div class="top">
    <div class="subtitle">Fiyat Teklifi</div>
    <div class="client">${esc(data.party2_name || "—")}</div>
    <div class="date">${esc(data.contract_date || "")}</div>
  </div>
  <div class="bottom">
    ${progCards || '<div class="card"><div class="card-title">No program specified</div></div>'}
    ${data.notes ? `<div class="notes-box"><div class="notes-label">Notlar</div><div class="notes-text">${esc(data.notes)}</div></div>` : ""}
  </div>
</body></html>`;
}

async function generateContractSlide(contractData, theme = {}) {
  const html = buildContractSlideHtml(contractData, theme);
  const htmlPath = path.join(TMP_DIR, `canva_slide_${Date.now()}.html`);
  fs.writeFileSync(htmlPath, html, "utf-8");
  const browser = await puppeteer.launch({ executablePath: EDGE_PATH, headless: true, args: ["--no-sandbox","--disable-setuid-sandbox"] });
  const page = await browser.newPage();
  await page.goto("file:///" + htmlPath.replaceAll("\\", "/"), { waitUntil: "networkidle0" });
  const pdfBytes = await page.pdf({ width: "338.67mm", height: "190.5mm", printBackground: true, margin: { top:"0mm", bottom:"0mm", left:"0mm", right:"0mm" } });
  await browser.close();
  fs.unlinkSync(htmlPath);
  return Buffer.from(pdfBytes);
}


async function mergeCanvaPdfWithSlide(canvaPdfBytes, slidePdfBytes, slideIndex) {
  const canvaDoc = await PDFDocument.load(canvaPdfBytes);
  const slideDoc = await PDFDocument.load(slidePdfBytes);
  const idx = Math.max(0, slideIndex - 1);

  // Get Canva's page dimensions so we can match them exactly
  const refIdx = Math.min(idx, canvaDoc.getPageCount() - 1);
  const { width: targetW, height: targetH } = canvaDoc.getPage(refIdx).getSize();

  // Remove the original slide at that position
  if (idx < canvaDoc.getPageCount()) canvaDoc.removePage(idx);

  // Create a new page at Canva's exact dimensions and draw our slide scaled to fill it
  const [embedded] = await canvaDoc.embedPages([slideDoc.getPage(0)]);
  const newPage = canvaDoc.insertPage(Math.min(idx, canvaDoc.getPageCount()));
  newPage.setSize(targetW, targetH);
  newPage.drawPage(embedded, { x: 0, y: 0, width: targetW, height: targetH });

  return Buffer.from(await canvaDoc.save());
}

// Find the deck's built-in pricing page (its heading contains "ÜCRETLENDİRME")
// so the generated slide replaces it, instead of assuming second-to-last —
// decks with trailing closing/back-cover pages break that assumption.
// Returns a 1-indexed page number, or the fallback if none is found.
async function findPricingPageIndex(pdfBytes, fallbackIndex) {
  try {
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(pdfBytes), useSystemFonts: true, verbosity: 0 }).promise;
    let found = -1;
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      const text = tc.items.map(it => it.str).join(" ").toLocaleUpperCase("tr-TR");
      if (text.includes("ÜCRETLENDİRME")) found = i; // last match wins
    }
    await doc.destroy();
    return found > 0 ? found : fallbackIndex;
  } catch { return fallbackIndex; }
}

// ── GENERATED COVER SLIDE ────────────────────────────────────────
// One artwork (blob + waves) in three colorways, sampled from the Canva
// covers. A presentation opts in by having cover_title set; otherwise its
// original Canva cover is kept and only the company name is stamped on.
const COVER_LOGO = (() => {
  try { return "data:image/png;base64," + fs.readFileSync(path.join(__dirname, "sns_logo.png")).toString("base64"); }
  catch { return ""; }
})();

// Montserrat is bundled (assets/fonts) and embedded into the render, so covers
// look identical regardless of what fonts the host machine has installed.
// Without this the Linux server silently falls back to DejaVu Sans.
const COVER_FONT_CSS = (() => {
  const face = (file, weight) => {
    try {
      const b64 = fs.readFileSync(path.join(__dirname, "assets", "fonts", file)).toString("base64");
      return `@font-face{font-family:'CoverSans';font-style:normal;font-weight:${weight};src:url(data:font/ttf;base64,${b64}) format('truetype');}`;
    } catch { return ""; }
  };
  const css = face("Montserrat-Bold.ttf", 700) + face("Montserrat-ExtraBold.ttf", 800);
  if (!css) console.warn("[cover] Montserrat not found in assets/fonts — covers will use a fallback font.");
  return css;
})();

const COVER_COLORS = {
  // navy -> plum -> burgundy, matching the transition on the real covers
  red: {
    blobFrom: "#232B5E", blobMid: "#5E2B4E", blobTo: "#8E2536",
    wave: "#B0392B", title: "#1B3A5C", sub: "#B0392B",
    tagBorder: "#1B3A5C", tagBg: "rgba(27,58,92,0.06)", tagText: "#1B3A5C",
    dotA: "#2B3A7A", dotB: "#B0392B", pill: "#1B1B44", brand: "#B0392B",
  },
  green: {
    blobFrom: "#0B3E64", blobMid: "#125E5E", blobTo: "#5C9B2E",
    wave: "#6FA83C", title: "#17A24A", sub: "#22409B",
    tagBorder: "#22409B", tagBg: "rgba(34,64,155,0.06)", tagText: "#1B2E5E",
    dotA: "#2B4CA8", dotB: "#2F4FA8", pill: "#1B2E5E", brand: "#1B2E5E",
  },
  // light + airy: periwinkle -> turquoise, pale waves (as on the real cover)
  blue: {
    blobFrom: "#7A8AE0", blobMid: "#4FB4E6", blobTo: "#5ADCD8",
    wave: "#8CC8F0", title: "#1B3A7A", sub: "#29ABE2",
    tagBorder: "#1B3A7A", tagBg: "rgba(27,58,122,0.06)", tagText: "#1B3A7A",
    dotA: "#2B4CA8", dotB: "#4FD0E0", pill: "#1B2E5E", brand: "#1B3A7A",
  },
};

function coverArtSvg(c) {
  const waves = [];
  for (let i = 0; i < 26; i++) {
    const o = i * 13;
    waves.push(`<path d="M ${1430 + o * 0.35},1080 C ${1400 + o * 0.5},${780 - o * 0.6} ${1560 + o * 0.5},${560 - o * 0.7} ${1900 + o * 0.2},${330 - o * 0.9}" fill="none" stroke="${c.wave}" stroke-width="1.6" opacity="${0.75 - i * 0.012}"/>`);
  }
  return `<defs><linearGradient id="blob" x1="0" y1="0" x2="1" y2="0.6">
    <stop offset="0%" stop-color="${c.blobFrom}"/><stop offset="45%" stop-color="${c.blobMid}"/><stop offset="100%" stop-color="${c.blobTo}"/>
  </linearGradient></defs>
  <path d="M 800,0 C 980,150 1120,190 1330,150 C 1560,105 1760,40 1920,0 L 1920,470 C 1700,470 1470,380 1270,250 C 1080,130 900,70 800,0 Z" fill="url(#blob)"/>
  <g>${waves.join("")}</g>
  <circle cx="585" cy="185" r="9" fill="${c.dotA}"/>
  <circle cx="865" cy="275" r="13" fill="${c.dotA}"/>
  <circle cx="960" cy="570" r="17" fill="${c.dotB}"/>
  <circle cx="770" cy="775" r="42" fill="${c.dotB}"/>`;
}

function buildCoverSlideHtml({ color, title, subtitle, company }) {
  const c = COVER_COLORS[color] || COVER_COLORS.red;
  const esc = s => String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const br = s => esc(s).replace(/\n/g, "<br/>");
  // Longer copy steps down a size so the column always fits above the footer.
  const tLen = String(title || "").length, sLen = String(subtitle || "").length;
  const titleSize = tLen > 90 ? 50 : tLen > 55 ? 60 : 78;
  const subSize   = sLen > 90 ? 30 : sLen > 45 ? 34 : 44;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  ${COVER_FONT_CSS}
  *{margin:0;padding:0;box-sizing:border-box;}
  body{width:1920px;height:1080px;background:#fff;overflow:hidden;
    font-family:'CoverSans','Montserrat','DejaVu Sans','Segoe UI',Arial,sans-serif;-webkit-font-smoothing:antialiased;}
  .slide{position:relative;width:1920px;height:1080px;background:#fff;overflow:hidden;}
  svg.art{position:absolute;inset:0;width:1920px;height:1080px;}
  .logo{position:absolute;left:100px;top:70px;width:160px;height:160px;border-radius:50%;
    background:#fff;box-shadow:0 6px 22px rgba(0,0,0,.18);object-fit:contain;padding:10px;}
  /* Text flows as one left column so long titles push the rest down
     instead of overlapping it. */
  .stack{position:absolute;left:58px;top:30%;width:54%;display:flex;
    flex-direction:column;align-items:flex-start;}
  .title{color:${c.title};font-weight:800;font-size:${titleSize}px;
    line-height:1.14;letter-spacing:.2px;}
  .subtitle{color:${c.sub};font-weight:700;font-size:${subSize}px;line-height:1.2;margin-top:34px;}
  .tag{margin-top:30px;max-width:100%;padding:16px 34px;border-radius:14px;
    background:${c.tagBg};border:2.5px solid ${c.tagBorder};color:${c.tagText};
    font-weight:700;font-size:38px;line-height:1.25;overflow-wrap:break-word;}
  .web{position:absolute;left:112px;bottom:52px;height:58px;display:flex;align-items:center;
    padding:0 34px;border-radius:29px;background:${c.pill};color:#fff;font-weight:700;font-size:25px;}
  .brand{position:absolute;right:70px;bottom:60px;color:${c.brand};font-weight:700;font-size:28px;}
  </style></head><body><div class="slide">
    <svg class="art" viewBox="0 0 1920 1080">${coverArtSvg(c)}</svg>
    ${COVER_LOGO ? `<img class="logo" src="${COVER_LOGO}"/>` : ""}
    <div class="stack">
      <div class="title">${br(title)}</div>
      ${subtitle ? `<div class="subtitle">${br(subtitle)}</div>` : ""}
      ${company ? `<div class="tag">${esc(company)}</div>` : ""}
    </div>
    <div class="web">www.sunandsun.com.tr</div>
    <div class="brand">Sun &amp; Sun Şirketler Grubu</div>
  </div></body></html>`;
}

async function generateCoverSlide(data) {
  const html = buildCoverSlideHtml(data);
  const htmlPath = path.join(TMP_DIR, `cover_slide_${Date.now()}.html`);
  fs.writeFileSync(htmlPath, html, "utf-8");
  const browser = await puppeteer.launch({ executablePath: EDGE_PATH, headless: true, args: ["--no-sandbox","--disable-setuid-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.goto("file:///" + htmlPath.replaceAll("\\", "/"), { waitUntil: "networkidle0" });
    const pdfBytes = await page.pdf({ width: "338.67mm", height: "190.5mm", printBackground: true, margin: { top:"0mm", bottom:"0mm", left:"0mm", right:"0mm" } });
    return Buffer.from(pdfBytes);
  } finally {
    await browser.close();
    fs.unlinkSync(htmlPath);
  }
}

// ── COVER COMPANY-NAME OVERLAY ───────────────────────────────────
// All 3 cover themes place the customer's company name in the same lower-left
// area (under the subtitle, above the website pill, over a white background),
// so a single position/color works for all of them. Tweak COVER_NAME_STYLE to
// nudge placement — values are fractions of the slide (top-left origin).
const COVER_NAME_STYLE = {
  left:     "8.7%",    // distance from the left edge (aligns with the titles)
  top:      "61%",     // distance from the top edge
  width:    "48%",     // wrap width for long names
  color:    "#1B2E5E", // dark navy — reads on all three white areas
  fontFrac: 0.042,     // font size as a fraction of slide height
};

async function renderCompanyNameOverlay(name, pageW, pageH) {
  const scale = 2; // render at 2x for crisp text
  const pxW = Math.round(pageW * scale);
  const pxH = Math.round(pageH * scale);
  const esc = s => String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const s = COVER_NAME_STYLE;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;width:${pxW}px;height:${pxH}px;background:transparent;overflow:hidden;}
    .name{position:absolute;left:${s.left};top:${s.top};width:${s.width};
      font-family:'Poppins','Segoe UI',Arial,sans-serif;font-weight:700;
      font-size:${Math.round(pxH * s.fontFrac)}px;line-height:1.15;color:${s.color};}
  </style></head><body><div class="name">${esc(name)}</div></body></html>`;
  const htmlPath = path.join(TMP_DIR, `cover_name_${Date.now()}.html`);
  fs.writeFileSync(htmlPath, html, "utf-8");
  const browser = await puppeteer.launch({ executablePath: EDGE_PATH, headless: true, args: ["--no-sandbox","--disable-setuid-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: pxW, height: pxH, deviceScaleFactor: 1 });
    await page.goto("file:///" + htmlPath.replaceAll("\\", "/"), { waitUntil: "networkidle0" });
    const png = await page.screenshot({ omitBackground: true, type: "png" });
    return Buffer.from(png);
  } finally {
    await browser.close();
    fs.unlinkSync(htmlPath);
  }
}

// Stamp the company name onto page 0 (the cover) of a merged deck PDF.
async function stampCompanyNameOnCover(pdfBytes, name) {
  if (!name || !name.trim()) return pdfBytes;
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(0);
  const { width, height } = page.getSize();
  const pngBytes = await renderCompanyNameOverlay(name.trim(), width, height);
  const png = await doc.embedPng(pngBytes);
  page.drawImage(png, { x: 0, y: 0, width, height });
  return Buffer.from(await doc.save());
}

// ── CANVA ROUTES ─────────────────────────────────────────────────

// GET /canva/config
app.get("/canva/config", authenticate, (req, res) => {
  const cfg = getCanvaConfig();
  res.json({ connected: !!cfg.access_token, has_credentials: !!(cfg.client_id && cfg.client_secret), client_id: cfg.client_id || "" });
});

// POST /canva/config — save client credentials (admin only)
app.post("/canva/config", authenticate, requireAdmin, (req, res) => {
  const { client_id, client_secret } = req.body || {};
  if (!client_id || !client_secret) return res.status(400).json({ error: "client_id and client_secret required" });
  const set = db.prepare("INSERT OR REPLACE INTO canva_config (key, value) VALUES (?, ?)");
  set.run("client_id", client_id.trim());
  set.run("client_secret", client_secret.trim());
  res.json({ ok: true });
});

// GET /canva/auth — start OAuth (opens in browser, no auth required)
app.get("/canva/auth", (req, res) => {
  const cfg = getCanvaConfig();
  if (!cfg.client_id) return res.status(400).send("<h2>Canva client_id not configured. Save credentials first.</h2>");
  const verifier = randomBytes(32).toString("base64url");
  db.prepare("INSERT OR REPLACE INTO canva_config (key, value) VALUES (?, ?)").run("oauth_verifier", verifier);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: cfg.client_id,
    redirect_uri: "http://127.0.0.1:3001/canva/callback",
    scope: "design:content:read design:meta:read",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "sns_erp"
  });
  res.redirect(`https://www.canva.com/api/oauth/authorize?${params}`);
});

// GET /canva/callback — OAuth callback
app.get("/canva/callback", async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send("<h2>No authorization code received.</h2>");
  const cfg = getCanvaConfig();
  try {
    const tokenResp = await fetch("https://api.canva.com/rest/v1/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        redirect_uri: "http://127.0.0.1:3001/canva/callback",
        code_verifier: cfg.oauth_verifier || ""
      })
    });
    const tokenData = await tokenResp.json();
    if (!tokenData.access_token) return res.status(400).send("Token exchange failed: " + JSON.stringify(tokenData));
    const set = db.prepare("INSERT OR REPLACE INTO canva_config (key, value) VALUES (?, ?)");
    set.run("access_token", tokenData.access_token);
    set.run("refresh_token", tokenData.refresh_token || "");
    set.run("token_expires_at", String(Date.now() + (tokenData.expires_in || 3600) * 1000));
    res.send(`<html><body style="font-family:'Segoe UI',sans-serif;text-align:center;padding:80px;background:#0f172a;color:#fff">
      <h2 style="font-size:28px;margin-bottom:12px">✓ Canva Connected!</h2>
      <p style="color:#8899b0">You can close this tab and return to the ERP.</p>
      <script>setTimeout(()=>window.close(),2000)</script>
    </body></html>`);
  } catch (e) {
    res.status(500).send("Error: " + e.message);
  }
});

// POST /canva/exchange — frontend sends the code received from Canva redirect
app.post("/canva/exchange", authenticate, async (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: "No code provided" });
  const cfg = getCanvaConfig();
  try {
    const tokenResp = await fetch("https://api.canva.com/rest/v1/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        redirect_uri: "http://127.0.0.1:3001/canva/callback",
        code_verifier: cfg.oauth_verifier || ""
      })
    });
    const tokenData = await tokenResp.json();
    if (!tokenData.access_token) return res.status(400).json({ error: "Token exchange failed: " + JSON.stringify(tokenData) });
    const set = db.prepare("INSERT OR REPLACE INTO canva_config (key, value) VALUES (?, ?)");
    set.run("access_token", tokenData.access_token);
    set.run("refresh_token", tokenData.refresh_token || "");
    set.run("token_expires_at", String(Date.now() + (tokenData.expires_in || 3600) * 1000));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /canva/designs
app.get("/canva/designs", authenticate, (req, res) => {
  res.json(db.prepare("SELECT * FROM canva_designs ORDER BY created_at DESC").all());
});

// POST /canva/designs
app.post("/canva/designs", authenticate, requireAdmin, (req, res) => {
  const { label, design_id, slide_index } = req.body || {};
  if (!label?.trim() || !design_id?.trim()) return res.status(400).json({ error: "label and design_id required" });
  const r = db.prepare("INSERT INTO canva_designs (label, design_id, slide_index) VALUES (?,?,?)").run(label.trim(), design_id.trim(), parseInt(slide_index) || 1);
  res.json(db.prepare("SELECT * FROM canva_designs WHERE id=?").get(r.lastInsertRowid));
});

// PUT /canva/designs/:id
app.put("/canva/designs/:id", authenticate, requireAdmin, (req, res) => {
  const { label, design_id, slide_index, accent_color, dark_color } = req.body || {};
  db.prepare("UPDATE canva_designs SET label=?, design_id=?, slide_index=?, accent_color=?, dark_color=? WHERE id=?")
    .run(label, design_id, parseInt(slide_index) || 1, accent_color || "#2563eb", dark_color || "#1a2e47", req.params.id);
  res.json(db.prepare("SELECT * FROM canva_designs WHERE id=?").get(req.params.id));
});

// GET /canva/my-presentations — list all Canva presentations from the user's account
app.get("/canva/my-presentations", authenticate, async (req, res) => {
  try {
    const token = await getValidCanvaToken();
    let designs = [], continuation = null;
    do {
      const url = new URL("https://api.canva.com/rest/v1/designs");
      url.searchParams.set("type", "presentation");
      url.searchParams.set("ownership", "owned");
      if (continuation) url.searchParams.set("continuation", continuation);
      const r = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) throw new Error("Canva API error: " + r.status);
      const data = await r.json();
      designs = designs.concat(data.items || []);
      continuation = data.continuation || null;
    } while (continuation && designs.length < 200);
    res.json(designs.map(d => ({ id: d.id, title: d.title || "Untitled", thumbnail: d.thumbnail?.url || null, updated_at: d.updated_at })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /canva/designs/:id/thumbnail — returns a fresh thumbnail URL for slide 1
app.get("/canva/designs/:id/thumbnail", authenticate, async (req, res) => {
  const design = db.prepare("SELECT * FROM canva_designs WHERE id=?").get(req.params.id);
  if (!design) return res.status(404).json({ error: "Not found" });
  try {
    const token = await getValidCanvaToken();
    const r = await fetch(`https://api.canva.com/rest/v1/designs/${design.design_id}/pages?limit=1`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await r.json();
    const thumb = data?.items?.[0]?.thumbnail?.url;
    if (!thumb) return res.status(404).json({ error: "No thumbnail" });
    res.json({ url: thumb });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /canva/designs/:id
app.delete("/canva/designs/:id", authenticate, requireAdmin, (req, res) => {
  db.prepare("DELETE FROM canva_designs WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// POST /canva/generate — export Canva PDF, inject dynamic slide, return merged PDF
app.post("/canva/generate", authenticate, async (req, res) => {
  const { designDbId, contractData } = req.body || {};
  const design = db.prepare("SELECT * FROM canva_designs WHERE id=?").get(designDbId);
  if (!design) return res.status(404).json({ error: "Design not found" });
  try {
    const token = await getValidCanvaToken();
    const [canvaPdfBytes, slidePdfBytes] = await Promise.all([
      exportCanvaDesignAsPdf(design.design_id, token),
      generateContractSlide(contractData || {}, { accent_color: design.accent_color, dark_color: design.dark_color })
    ]);
    const mergedPdfBytes = await mergeCanvaPdfWithSlide(canvaPdfBytes, slidePdfBytes, design.slide_index);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="presentation_${Date.now()}.pdf"`);
    res.send(mergedPdfBytes);
  } catch (e) {
    console.error("[canva/generate]", e);
    res.status(500).json({ error: e.message });
  }
});

// ── PRICING (PPTX substitution) ─────────────────────────────────

const PRICING_DESIGN_ID = "DAHIU8eLrYs";

async function exportCanvaDesignAsPptx(designId, token, pages = null) {
  const format = pages
    ? { type: "pptx", export_quality: "regular", pages }
    : { type: "pptx", export_quality: "regular" };
  const createResp = await fetch("https://api.canva.com/rest/v1/exports", {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ design_id: designId, format })
  });
  if (!createResp.ok) throw new Error("Canva PPTX export failed: " + createResp.status);
  const createData = await createResp.json();
  const exportId = createData.job?.id;
  if (!exportId) throw new Error("No export job ID: " + JSON.stringify(createData));
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const pollData = await fetch(`https://api.canva.com/rest/v1/exports/${exportId}`, {
      headers: { "Authorization": `Bearer ${token}` }
    }).then(r => r.json());
    const job = pollData.job;
    if (job?.status === "success") {
      const url = job.urls?.[0];
      if (!url) throw new Error("No download URL in PPTX export");
      return Buffer.from(await (await fetch(url)).arrayBuffer());
    }
    if (job?.status === "failed") throw new Error("Canva PPTX export job failed");
  }
  throw new Error("Canva PPTX export timed out");
}

function replacePptxPlaceholders(pptxBuffer, replacements) {
  const zip = new PizZip(pptxBuffer);
  // Font substitution map — replaces fonts LibreOffice doesn't have with system equivalents
  const FONT_SUBS = {
    "Montserrat Bold":    "Calibri",
    "Montserrat":         "Calibri",
    "Raleway":            "Calibri",
    "Lato":               "Calibri",
    "Poppins":            "Calibri",
    "Nunito":             "Calibri",
  };

  // Consolidate split runs in a paragraph then replace — handles Canva's XML fragmentation
  function processXml(xml) {
    // Step 1: consolidate placeholder text split across <a:r> runs within each <a:p>
    xml = xml.replace(/(<a:p\b[^>]*>)([\s\S]*?)(<\/a:p>)/g, (full, open, inner, close) => {
      // collect all run texts in this paragraph
      const texts = [];
      const runRe = /(<a:r\b[^>]*>)([\s\S]*?)(<\/a:r>)/g;
      let m;
      while ((m = runRe.exec(inner)) !== null) {
        const tMatch = m[2].match(/<a:t[^>]*>([\s\S]*?)<\/a:t>/);
        texts.push({ full: m[0], text: tMatch ? tMatch[1] : "" });
      }
      const combined = texts.map(t => t.text).join("");
      const hasPlaceholder = Object.keys(replacements).some(k => combined.includes(k));
      if (!hasPlaceholder) return full;
      // rebuild: keep first run's properties, put combined (replaced) text in it, drop other runs
      if (texts.length === 0) return full;
      let replaced = combined;
      for (const [k, v] of Object.entries(replacements)) {
        replaced = replaced.replaceAll(k, v);
      }
      const firstRun = texts[0].full;
      const rPropsMatch = firstRun.match(/<a:rPr[\s\S]*?\/>/)?.[0] || firstRun.match(/<a:rPr[\s\S]*?<\/a:rPr>/)?.[0] || "";
      const newRun = `<a:r>${rPropsMatch}<a:t>${escapeXml(replaced)}</a:t></a:r>`;
      // replace all runs in inner with single new run
      const newInner = inner.replace(/(<a:r\b[^>]*>[\s\S]*?<\/a:r>)+/, newRun);
      return `${open}${newInner}${close}`;
    });

    // Step 2: catch any remaining placeholders that survived as single runs
    for (const [k, v] of Object.entries(replacements)) {
      xml = xml.replaceAll(k, escapeXml(v));
    }
    // Step 3: substitute fonts LibreOffice can't render
    for (const [from, to] of Object.entries(FONT_SUBS)) {
      xml = xml.replaceAll(`typeface="${from}"`, `typeface="${to}"`);
    }
    return xml;
  }

  for (const name of Object.keys(zip.files)) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    let xml = zip.files[name].asText();
    // Apply font subs to ALL slides regardless of placeholders
    for (const [from, to] of Object.entries(FONT_SUBS)) {
      xml = xml.replaceAll(`typeface="${from}"`, `typeface="${to}"`);
    }
    const hasAny = Object.keys(replacements).some(k => xml.includes(k));
    if (!hasAny) { zip.file(name, xml); continue; }
    zip.file(name, processXml(xml));
  }

  return zip.generate({ type: "nodebuffer" });
}

function buildPricingSlideHtml(d) {
  const esc = s => String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const fmtNum = s => String(s||"").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const NOTE_TR = {
    "Based on approved support": "Onaylatılan Destek Tutarı Üzerinden Hesaplanacaktır",
    "Based on approved grant":   "Onaylatılan Hibe Tutarı Üzerinden Hesaplanacaktır",
    "Based on approved loan":    "Onaylatılan Kredi Tutarı Üzerinden Hesaplanacaktır",
    "Based on benefit provided": "Sağlanan Fayda Üzerinden Hesaplanacaktır",
  };
  const trNote = s => NOTE_TR[s] || s;
  const n = Math.min(Math.max(parseInt(d.num_options) || 1, 1), 3);
  const opts = (d.opt || []).slice(0, n);
  while (opts.length < n) opts.push({});

  const BADGE_COLORS = ["#ad3125", "#0b3e64", "#1B5EA8"];

  const cardHtml = (o, valSize) => {
    const fee2 = o.succ_fee_2;
    return `<div class="card">
      <div class="price-label">Peşinat</div>
      <div class="price-value" style="font-size:${valSize}px">${esc(o.dp ? fmtNum(o.dp)+" TL + KDV" : "")}</div>
      <hr class="divider">
      <div class="price-label">Başarı Primi 1</div>
      <div class="price-value" style="font-size:${valSize}px;margin-bottom:4px">${esc(o.succ_fee_1 ? "%"+o.succ_fee_1+" + KDV" : "")}</div>
      ${o.note1 ? `<div class="price-note">${esc(trNote(o.note1))}</div>` : `<div style="margin-bottom:10px"></div>`}
      ${fee2 ? `<hr class="divider">
      <div class="price-label">Başarı Primi 2</div>
      <div class="price-value" style="font-size:${valSize}px;margin-bottom:4px">${esc("%"+fee2+" + KDV")}</div>
      ${o.note2 ? `<div class="price-note" style="margin-bottom:0">${esc(trNote(o.note2))}</div>` : ""}` : ""}
    </div>`;
  };

  const is1 = n === 1, is3 = n === 3;
  const gap       = is3 ? "14px" : "18px";
  const topPad    = is1 ? "26px 80px 0" : is3 ? "20px 16px 0" : "22px 20px 0";
  const valSize   = is3 ? 20 : is1 ? 26 : 22;
  const labelSize = is3 ? 11 : 13;
  const noteSize  = is3 ? 10 : 11;
  const cardPad   = "22px 40px";
  const cardW     = "350px";
  const notesW    = is1 ? cardW : `calc(${n} * ${cardW} + ${n-1} * ${gap})`;

  const badgeInner = (o, i) => {
    const title = (o.title || "").trim();
    return title
      ? `<span style="font-size:23px;opacity:0.85;display:block">Seçenek ${i+1}</span><span style="font-size:25px;display:block">${esc(title)}</span>`
      : `Seçenek ${i+1}`;
  };

  const badgesHtml = is1
    ? `<div class="badge" style="background:${BADGE_COLORS[0]}">${opts[0]?.title ? `<span style="font-size:23px;opacity:0.85;display:block">Seçenek 1</span><span style="font-size:25px;display:block">${esc(opts[0].title)}</span>` : "FİYATLANDIRMA"}</div>`
    : `<div class="badges">${opts.map((o, i) =>
        `<div class="badge" style="background:${BADGE_COLORS[i]}">${badgeInner(o, i)}</div>`
      ).join("")}</div>`;

  const cardsHtml = is1
    ? cardHtml(opts[0], valSize)
    : `<div class="cols">${opts.map(o => cardHtml(o, valSize)).join("")}</div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Arial', sans-serif; color: #0b3e64; width: 338.67mm; height: 190.5mm; overflow: hidden; }
.page { display: flex; flex-direction: column; height: 190.5mm; position: relative; }

/* White top half */
.top { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; padding: 80px 80px 0; background: #fff; position: relative; overflow: hidden; }
.deco-tr { position: absolute; width: 90px; height: 90px; border-radius: 50%; background: #ad3125; top: -30px; right: -25px; }
.title { font-size: ${is3 ? 36 : 40}px; font-weight: 900; color: #ad3125; letter-spacing: 4px; }

/* Dark bottom half — overflow:hidden so decos are clipped cleanly */
.dark-section { flex: 1; background: #081828; position: relative; overflow: hidden; }
.deco-left { position: absolute; width: 36px; height: 36px; border-radius: 50%; background: #0b3e64; left: 24px; top: 42%; }
.deco-br { position: absolute; width: 150px; height: 150px; border-radius: 50%; background: #ad3125; right: -50px; bottom: -55px; opacity: 0.85; }
.deco-bl { position: absolute; width: 120px; height: 120px; border-radius: 50%; background: radial-gradient(circle, #ad3125 0%, transparent 70%); left: -30px; bottom: -30px; opacity: 0.7; }
.notes-wrap { margin-top: 12px; width: ${notesW}; background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.25); border-radius: 8px; padding: 10px 16px; }
.notes-text { font-size: 13px; color: rgba(255,255,255,0.92); font-style: italic; line-height: 1.6; text-align: center; white-space: pre-wrap; }

/* Badge+card group: absolutely positioned on the page, straddling the boundary */
.card-group { position: absolute; left: 50%; transform: translateX(-50%); top: calc(50% - ${d.gen_note ? 150 : 120}px); z-index: 10; display: flex; flex-direction: column; align-items: center; }
.badge { display: block; width: ${cardW}; color: #fff; font-size: 14px; font-weight: 700; padding: 11px 14px; text-align: center; border-radius: 6px 6px 0 0; word-break: break-word; overflow: hidden; box-sizing: border-box; }
.badges { display: flex; gap: ${gap}; justify-content: center; }
.badges .badge { flex: 0 0 ${cardW}; width: ${cardW}; border-radius: 6px 6px 0 0; }
.cols { display: flex; gap: ${gap}; }
.card { width: ${cardW}; flex: 0 0 ${cardW}; background: #fff; border-radius: 0 0 12px 12px; padding: ${cardPad}; box-shadow: 0 8px 32px rgba(0,0,0,0.5); }
.price-label { text-align: center; font-size: ${labelSize}px; color: #ad3125; font-weight: 700; margin-bottom: 3px; }
.price-value { text-align: center; font-weight: 900; color: #0b3e64; margin-bottom: 10px; white-space: nowrap; }
.price-note { text-align: center; font-size: ${noteSize}px; color: #555; font-style: italic; margin-bottom: 10px; }
.divider { border: none; border-top: 1px solid #dde4f0; margin: 8px 0 12px; }
</style></head><body>
<div class="page">
  <div class="top">
    <div class="deco-tr"></div>
    <div class="title">ÜCRETLENDİRME</div>
  </div>
  <div class="dark-section">
    <div class="deco-left"></div>
    <div class="deco-br"></div>
    <div class="deco-bl"></div>
  </div>
  <div class="card-group">
    ${badgesHtml}
    ${cardsHtml}
    ${d.gen_note ? `<div class="notes-wrap"><div class="notes-text">${esc(d.gen_note)}</div></div>` : ""}
  </div>
</div>
</body></html>`;
}

function buildGreenPricingSlideHtml(d) {
  // Same structure as buildPricingSlideHtml but with green/navy color scheme
  const src = buildPricingSlideHtml(d);
  return src
    .replaceAll("#ad3125", "#4B6428")   // red → green
    .replaceAll("#0b3e64", "#1B2E5E")   // blue → navy
    .replaceAll("#081828", "linear-gradient(135deg, #2D5016 0%, #1B2E5E 100%)") // won't work on background shorthand
    // Handle background separately
    .replace("background: #081828", "background: linear-gradient(135deg, #2D5016 0%, #1B2E5E 100%)")
    .replaceAll("color: #0b3e64", "color: #1B2E5E")
    .replaceAll("#dde4f0", "#E0EAF4");
}

function buildDiscountPricingSlideHtml(d) {
  const esc = s => String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const fmtNum = s => String(s||"").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const n = Math.min(Math.max(parseInt(d.num_options) || 1, 1), 3);
  const opts = (d.opt || []).slice(0, n);
  while (opts.length < n) opts.push({});

  const BADGE_COLORS = ["#ad3125", "#0b3e64", "#1B5EA8"];
  const is1 = n === 1, is3 = n === 3;
  const gap       = is3 ? "14px" : "18px";
  const valSize   = is3 ? 20 : is1 ? 26 : 22;
  const labelSize = is3 ? 11 : 13;
  const noteSize  = is3 ? 10 : 11;
  const cardPad   = "22px 40px";
  const cardW     = "350px";
  const notesW    = is1 ? cardW : `calc(${n} * ${cardW} + ${n-1} * ${gap})`;

  const cardHtml = (o, valSize) => {
    const fee2 = o.succ_fee_2;
    return `<div class="card">
      <div class="price-label">Peşinat</div>
      ${o.dp_original ? `<div style="text-align:center;font-size:${valSize-1}px;color:#555;text-decoration:line-through;margin-bottom:2px;font-weight:700;">${esc(fmtNum(o.dp_original))} TL + KDV</div>` : ""}
      <div class="price-value" style="font-size:${valSize}px">${esc(o.dp ? fmtNum(o.dp)+" TL + KDV" : "")}</div>
      <hr class="divider">
      <div class="price-label">Başarı Primi 1</div>
      <div class="price-value" style="font-size:${valSize}px;margin-bottom:4px">${esc(o.succ_fee_1 ? "%"+o.succ_fee_1+" + KDV" : "")}</div>
      ${o.note1 ? `<div class="price-note">${esc(o.note1)}</div>` : `<div style="margin-bottom:10px"></div>`}
      ${fee2 ? `<hr class="divider">
      <div class="price-label">Başarı Primi 2</div>
      <div class="price-value" style="font-size:${valSize}px;margin-bottom:4px">${esc("%"+fee2+" + KDV")}</div>
      ${o.note2 ? `<div class="price-note" style="margin-bottom:0">${esc(o.note2)}</div>` : ""}` : ""}
    </div>`;
  };

  const badgeInner = (o, i) => {
    const title = (o.title || "").trim();
    return title
      ? `<span style="font-size:23px;opacity:0.85;display:block">Seçenek ${i+1}</span><span style="font-size:25px;display:block">${esc(title)}</span>`
      : `Seçenek ${i+1}`;
  };

  const badgesHtml = is1
    ? `<div class="badge" style="background:${BADGE_COLORS[0]}">${opts[0]?.title ? `<span style="font-size:23px;opacity:0.85;display:block">Seçenek 1</span><span style="font-size:25px;display:block">${esc(opts[0].title)}</span>` : "FİYATLANDIRMA"}</div>`
    : `<div class="badges">${opts.map((o, i) =>
        `<div class="badge" style="background:${BADGE_COLORS[i]}">${badgeInner(o, i)}</div>`
      ).join("")}</div>`;

  const cardsHtml = is1
    ? cardHtml(opts[0], valSize)
    : `<div class="cols">${opts.map(o => cardHtml(o, valSize)).join("")}</div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Arial', sans-serif; color: #0b3e64; width: 338.67mm; height: 190.5mm; overflow: hidden; }
.page { display: flex; flex-direction: column; height: 190.5mm; position: relative; }
.top { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; padding: 80px 80px 0; background: #fff; position: relative; overflow: hidden; }
.deco-tr { position: absolute; width: 90px; height: 90px; border-radius: 50%; background: #ad3125; top: -30px; right: -25px; }
.title { font-size: ${is3 ? 36 : 40}px; font-weight: 900; color: #ad3125; letter-spacing: 4px; }
.dark-section { flex: 1; background: #081828; position: relative; overflow: hidden; }
.deco-left { position: absolute; width: 36px; height: 36px; border-radius: 50%; background: #0b3e64; left: 24px; top: 42%; }
.deco-br { position: absolute; width: 150px; height: 150px; border-radius: 50%; background: #ad3125; right: -50px; bottom: -55px; opacity: 0.85; }
.deco-bl { position: absolute; width: 120px; height: 120px; border-radius: 50%; background: radial-gradient(circle, #ad3125 0%, transparent 70%); left: -30px; bottom: -30px; opacity: 0.7; }
.notes-wrap { margin-top: 12px; width: ${notesW}; background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.25); border-radius: 8px; padding: 10px 16px; }
.notes-text { font-size: 13px; color: rgba(255,255,255,0.92); font-style: italic; line-height: 1.6; text-align: center; white-space: pre-wrap; }
.card-group { position: absolute; left: 50%; transform: translateX(-50%); top: calc(50% - ${d.gen_note ? 150 : 120}px); z-index: 10; display: flex; flex-direction: column; align-items: center; }
.badge { display: block; width: ${cardW}; color: #fff; font-size: 14px; font-weight: 700; padding: 11px 14px; text-align: center; border-radius: 6px 6px 0 0; word-break: break-word; overflow: hidden; box-sizing: border-box; }
.badges { display: flex; gap: ${gap}; justify-content: center; }
.badges .badge { flex: 0 0 ${cardW}; width: ${cardW}; border-radius: 6px 6px 0 0; }
.cols { display: flex; gap: ${gap}; }
.card { width: ${cardW}; flex: 0 0 ${cardW}; background: #fff; border-radius: 0 0 12px 12px; padding: ${cardPad}; box-shadow: 0 8px 32px rgba(0,0,0,0.5); }
.price-label { text-align: center; font-size: ${labelSize}px; color: #ad3125; font-weight: 700; margin-bottom: 3px; }
.price-value { text-align: center; font-weight: 900; color: #0b3e64; margin-bottom: 10px; white-space: nowrap; }
.price-note { text-align: center; font-size: ${noteSize}px; color: #555; font-style: italic; margin-bottom: 10px; }
.divider { border: none; border-top: 1px solid #dde4f0; margin: 8px 0 12px; }
</style></head><body>
<div class="page">
  <div class="top">
    <div class="deco-tr"></div>
    <div class="title">ÜCRETLENDİRME</div>
  </div>
  <div class="dark-section">
    <div class="deco-left"></div>
    <div class="deco-br"></div>
    <div class="deco-bl"></div>
  </div>
  <div class="card-group">
    ${badgesHtml}
    ${cardsHtml}
    ${d.gen_note ? `<div class="notes-wrap"><div class="notes-text">${esc(d.gen_note)}</div></div>` : ""}
  </div>
</div>
</body></html>`;
}

function buildGreenDiscountPricingSlideHtml(d) {
  const src = buildDiscountPricingSlideHtml(d);
  return src
    .replaceAll("#ad3125", "#4B6428")
    .replaceAll("#0b3e64", "#1B2E5E")
    .replace("background: #081828", "background: linear-gradient(135deg, #2D5016 0%, #1B2E5E 100%)")
    .replaceAll("color: #0b3e64", "color: #1B2E5E")
    .replaceAll("#dde4f0", "#E0EAF4");
}

// Turquoise / navy variant — matches the "Mavi Belge" (Su Verimliliği) decks.
function buildTurquoisePricingSlideHtml(d) {
  return buildPricingSlideHtml(d)
    .replaceAll("#ad3125", "#0E9BC4")
    .replaceAll("#0b3e64", "#123A63")
    .replace("background: #081828", "background: linear-gradient(135deg, #0A2A44 0%, #12557A 100%)")
    .replaceAll("#dde4f0", "#D6EAF2");
}
function buildTurquoiseDiscountPricingSlideHtml(d) {
  return buildDiscountPricingSlideHtml(d)
    .replaceAll("#ad3125", "#0E9BC4")
    .replaceAll("#0b3e64", "#123A63")
    .replace("background: #081828", "background: linear-gradient(135deg, #0A2A44 0%, #12557A 100%)")
    .replaceAll("#dde4f0", "#D6EAF2");
}

async function generatePricingSlide(data) {
  const isTurq = data.theme === "turquoise";
  let html;
  if (data.discount) {
    html = data.theme === "green" ? buildGreenDiscountPricingSlideHtml(data)
         : isTurq ? buildTurquoiseDiscountPricingSlideHtml(data)
         : buildDiscountPricingSlideHtml(data);
  } else {
    html = data.theme === "green" ? buildGreenPricingSlideHtml(data)
         : isTurq ? buildTurquoisePricingSlideHtml(data)
         : buildPricingSlideHtml(data);
  }
  const htmlPath = path.join(TMP_DIR, `pricing_slide_${Date.now()}.html`);
  fs.writeFileSync(htmlPath, html, "utf-8");
  const browser = await puppeteer.launch({ executablePath: EDGE_PATH, headless: true, args: ["--no-sandbox","--disable-setuid-sandbox"] });
  const page = await browser.newPage();
  await page.goto("file:///" + htmlPath.replaceAll("\\", "/"), { waitUntil: "networkidle0" });
  const pdfBytes = await page.pdf({ width: "338.67mm", height: "190.5mm", printBackground: true, margin: { top:"0mm", bottom:"0mm", left:"0mm", right:"0mm" } });
  await browser.close();
  fs.unlinkSync(htmlPath);
  return Buffer.from(pdfBytes);
}

async function pricingSlideToPdf(pptxBuffer) {
  const dir = path.join(TMP_DIR, `pricing_${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const pptxPath = path.join(dir, "slide.pptx");
  fs.writeFileSync(pptxPath, pptxBuffer);
  const loProfile = path.join(dir, "lo_profile");
  fs.mkdirSync(loProfile, { recursive: true });
  try {
    execSync(`"${LIBREOFFICE}" --headless --norestore -env:UserInstallation="file:///${loProfile.replace(/\\/g, "/")}" --convert-to pdf --outdir "${dir}" "${pptxPath}"`, { timeout: 90000 });
  } finally {
    fs.rmSync(loProfile, { recursive: true, force: true });
  }
  const pdfPath = path.join(dir, "slide.pdf");
  if (!fs.existsSync(pdfPath)) throw new Error("LibreOffice did not produce a PDF");
  const pdfBytes = fs.readFileSync(pdfPath);
  fs.rmSync(dir, { recursive: true, force: true });
  return pdfBytes;
}

// ── PROGRAM PRESENTATIONS ────────────────────────────────────────

app.get("/presentations", authenticate, (req, res) => {
  res.json(db.prepare("SELECT * FROM program_presentations ORDER BY category, name").all());
});

// Resolve a Canva design ID from a pasted value: a direct canva.com/design/…
// URL, a raw design ID, or a short link (canva.link/…) that redirects to one.
async function resolveCanvaDesignId(link) {
  const s = (link || "").trim();
  if (!s) return "";
  let m = s.match(/canva\.com\/design\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  if (!s.includes("/") && /^[A-Za-z0-9_-]{8,}$/.test(s)) return s; // raw design id
  try {
    const r = await fetch(s, { redirect: "follow", signal: AbortSignal.timeout(10000) });
    m = r.url.match(/canva\.com\/design\/([A-Za-z0-9_-]+)/);
    if (m) return m[1];
  } catch (e) { /* unresolved */ }
  return "";
}

app.post("/presentations", authenticate, requireAdmin, async (req, res) => {
  const { category, name, canva_link, theme } = req.body || {};
  if (!name || !canva_link) return res.status(400).json({ error: "name and canva_link required" });
  const design_id = await resolveCanvaDesignId(canva_link);
  if (!design_id) return res.status(400).json({ error: "Could not read a Canva design ID from that link. Open the design in Canva and paste its canva.com/design/… URL (or the design ID itself)." });
  const row = db.prepare("INSERT INTO program_presentations (category, name, canva_link, design_id, theme) VALUES (?,?,?,?,?)").run(category || "", name.trim(), canva_link.trim(), design_id, theme === "green" ? "green" : "blue");
  res.json(db.prepare("SELECT * FROM program_presentations WHERE id=?").get(row.lastInsertRowid));
});

app.put("/presentations/:id", authenticate, requireAdmin, async (req, res) => {
  let { category, name, canva_link, design_id } = req.body || {};
  // If no explicit design_id given, try to (re)resolve it from the link
  if (!design_id && canva_link) design_id = await resolveCanvaDesignId(canva_link);
  db.prepare("UPDATE program_presentations SET category=?, name=?, canva_link=?, design_id=? WHERE id=?").run(category || "", name || "", canva_link || "", design_id || "", req.params.id);
  res.json(db.prepare("SELECT * FROM program_presentations WHERE id=?").get(req.params.id));
});

app.delete("/presentations/:id", authenticate, requireAdmin, (req, res) => {
  db.prepare("DELETE FROM program_presentations WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// POST /pricing/generate-program — renders pricing_Xprogram.html and merges into Canva presentation
app.post("/pricing/generate-program", authenticate, async (req, res) => {
  const { num_programs, party2_name, contract_date, notes, programs, design_id, odoo_partner_id } = req.body || {};
  const n = Math.min(Math.max(parseInt(num_programs) || 1, 1), 3);
  const file = n === 1 ? "pricing_1program.html" : n === 2 ? "pricing_2programs.html" : "pricing_3programs.html";
  const p = programs || [];
  const replacements = {
    "@@party2_name@@":    party2_name   || "",
    "@@contract_date@@":  contract_date || "",
    "@@notes@@":          notes         || "",
    "@@program_name@@":   p[0]?.name    || "",
    "@@down_payment@@":   p[0]?.fee     || "",
    "@@success_bonus@@":  p[0]?.bonus   || "",
    "@@program2_name@@":  p[1]?.name    || "",
    "@@program2_fee@@":   p[1]?.fee     || "",
    "@@program2_bonus@@": p[1]?.bonus   || "",
    "@@program3_name@@":  p[2]?.name    || "",
    "@@program3_fee@@":   p[2]?.fee     || "",
    "@@program3_bonus@@": p[2]?.bonus   || "",
  };
  try {
    // Render the HTML template with Puppeteer
    let html = fs.readFileSync(path.join(__dirname, file), "utf-8");
    for (const [k, v] of Object.entries(replacements)) html = html.replaceAll(k, v);
    const htmlPath = path.join(TMP_DIR, `prog_pricing_${Date.now()}.html`);
    fs.writeFileSync(htmlPath, html, "utf-8");
    const browser = await puppeteer.launch({ executablePath: EDGE_PATH, headless: true, args: ["--no-sandbox","--disable-setuid-sandbox"] });
    const pg = await browser.newPage();
    await pg.goto("file:///" + htmlPath.replaceAll("\\", "/"), { waitUntil: "networkidle0" });
    const slidePdfBytes = Buffer.from(await pg.pdf({ width: "338.67mm", height: "190.5mm", printBackground: true, margin: { top:"0mm", bottom:"0mm", left:"0mm", right:"0mm" } }));
    await browser.close();
    fs.unlinkSync(htmlPath);

    // Merge into the Canva presentation, replacing its built-in pricing page
    let finalPdfBytes;
    const targetDesignId = (design_id || "").trim() || PRICING_DESIGN_ID;
    try {
      const token = await getValidCanvaToken();
      const canvaPdfBytes = await exportCanvaDesignAsPdf(targetDesignId, token);
      const canvaDoc = await PDFDocument.load(canvaPdfBytes);
      const slideIndex = await findPricingPageIndex(canvaPdfBytes, canvaDoc.getPageCount() - 1);
      finalPdfBytes = await mergeCanvaPdfWithSlide(canvaPdfBytes, slidePdfBytes, slideIndex);
    } catch (canvaErr) {
      console.warn("[pricing/generate-program] Canva unavailable — returning slide only:", canvaErr.message);
      finalPdfBytes = slidePdfBytes;
    }

    // Log this generation for the History view (non-fatal if it fails), persist
    // the PDF for later download, and drop a chatter note on the Odoo company.
    try {
      const presRow = db.prepare("SELECT name FROM program_presentations WHERE design_id=?").get(targetDesignId);
      const info = db.prepare("INSERT INTO price_quotes (mode, client_name, program_name, data, created_by, created_by_name) VALUES ('program',?,?,?,?,?)")
        .run((party2_name || "").trim(), presRow?.name || "",
             JSON.stringify({ num_programs: n, party2_name: party2_name || "", contract_date: contract_date || "", notes: notes || "", programs: p, design_id: targetDesignId }),
             req.user?.id, req.user?.name || req.user?.email);
      const fname = persistGenerated("pricequote", info.lastInsertRowid, "pdf", Buffer.from(finalPdfBytes));
      if (fname) db.prepare("UPDATE price_quotes SET stored_file=? WHERE id=?").run(fname, info.lastInsertRowid);
      notifyOdooChatter(party2_name, req.user?.name || req.user?.email, "Fiyat Teklifi", odoo_partner_id, {
        name: `${((party2_name || "Teklif").trim().replace(/[\/:*?"<>|]/g, "") || "Teklif")}_Fiyat_Teklifi.pdf`,
        b64: Buffer.from(finalPdfBytes).toString("base64"),
        mimetype: "application/pdf",
        label: "Teklifi Görüntüle",
      }, req.user?.email);
      pushDailyPrepToOdoo(); // refresh today's prep counts for the 18:30 report
    } catch (logErr) { console.error("[pricing/generate-program log]", logErr); }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="pricing_${Date.now()}.pdf"`);
    res.send(finalPdfBytes);
  } catch (e) {
    console.error("[pricing/generate-program]", e);
    res.status(500).json({ error: e.message });
  }
});

// POST /pricing/generate
app.post("/pricing/generate", authenticate, async (req, res) => {
  const { num_options, opt, gen_note, design_id, theme, discount, client_name, odoo_partner_id } = req.body || {};
  const data = { num_options: num_options || 1, opt: opt || [], gen_note: gen_note || "", theme: theme || "blue", discount: !!discount };
  const targetDesignId = (design_id || "").trim() || PRICING_DESIGN_ID;
  const pres = db.prepare("SELECT cover_color, cover_title, cover_subtitle, fixed_quote FROM program_presentations WHERE design_id=?").get(targetDesignId);
  // A fixed quote keeps the deck's own pricing page: no options are entered, so
  // there is no slide to build and nothing to swap in.
  const fixedQuote = !!pres?.fixed_quote;
  try {
    const slidePdfBytes = fixedQuote ? null : await generatePricingSlide(data);

    let finalPdfBytes;
    try {
      const token = await getValidCanvaToken();
      const canvaPdfBytes = await exportCanvaDesignAsPdf(targetDesignId, token);
      if (fixedQuote) {
        finalPdfBytes = canvaPdfBytes;
      } else {
        // Replace the deck's built-in pricing page (found by its "ÜCRETLENDİRME"
        // heading); fall back to second-to-last if it can't be located.
        const canvaDoc = await PDFDocument.load(canvaPdfBytes);
        const slideIndex = await findPricingPageIndex(canvaPdfBytes, canvaDoc.getPageCount() - 1);
        finalPdfBytes = await mergeCanvaPdfWithSlide(canvaPdfBytes, slidePdfBytes, slideIndex);
      }

    } catch (canvaErr) {
      // A normal quote can still be useful as the bare options slide. A fixed
      // quote IS the Canva deck, so there is nothing to fall back to — say so
      // rather than send a blank or half a document.
      if (fixedQuote) {
        console.error("[pricing/generate] Canva unavailable for a fixed quote:", canvaErr.message);
        return res.status(502).json({ error: "Canva'ya ulaşılamadı, teklif oluşturulamadı. Lütfen tekrar deneyin." });
      }
      console.warn("[pricing/generate] Canva unavailable — returning slide only:", canvaErr.message);
      finalPdfBytes = slidePdfBytes;
    }

    // Cover: either generate it (when the presentation is configured for it)
    // or keep Canva's/the slide's and just stamp the company name on. This
    // renders through headless Chrome and is a local PDF-rendering step, not
    // a Canva call — a failure here (e.g. Chrome couldn't start in time) must
    // never be reported as "Canva unavailable", and should not throw away a
    // document Canva/the slide step already produced: skip the cosmetic
    // cover step and still deliver the rest.
    try {
      if (pres?.cover_title) {
        const coverPdfBytes = await generateCoverSlide({
          color: pres.cover_color || "red",
          title: pres.cover_title,
          subtitle: pres.cover_subtitle || "",
          company: (client_name || "").trim(),
        });
        finalPdfBytes = await mergeCanvaPdfWithSlide(finalPdfBytes, coverPdfBytes, 1);
      } else {
        finalPdfBytes = await stampCompanyNameOnCover(finalPdfBytes, client_name);
      }
    } catch (coverErr) {
      console.error("[pricing/generate] cover step failed — serving without the company-name stamp:", coverErr.message);
    }

    // Log this generation for the History view (non-fatal if it fails), persist
    // the PDF for later download, and drop a chatter note on the Odoo company.
    try {
      const presRow = db.prepare("SELECT name FROM program_presentations WHERE design_id=?").get(targetDesignId);
      const info = db.prepare("INSERT INTO price_quotes (mode, client_name, program_name, data, created_by, created_by_name) VALUES ('quote',?,?,?,?,?)")
        .run((client_name || "").trim(), presRow?.name || "",
             JSON.stringify({ ...data, client_name: client_name || "", design_id: targetDesignId }),
             req.user?.id, req.user?.name || req.user?.email);
      const fname = persistGenerated("pricequote", info.lastInsertRowid, "pdf", Buffer.from(finalPdfBytes));
      if (fname) db.prepare("UPDATE price_quotes SET stored_file=? WHERE id=?").run(fname, info.lastInsertRowid);
      notifyOdooChatter(client_name, req.user?.name || req.user?.email, "Fiyat Teklifi", odoo_partner_id, {
        name: `${((client_name || "Teklif").trim().replace(/[\/:*?"<>|]/g, "") || "Teklif")}_Fiyat_Teklifi.pdf`,
        b64: Buffer.from(finalPdfBytes).toString("base64"),
        mimetype: "application/pdf",
        label: "Teklifi Görüntüle",
      }, req.user?.email);
      pushDailyPrepToOdoo(); // refresh today's prep counts for the 18:30 report
    } catch (logErr) { console.error("[pricing/generate log]", logErr); }

    const safeName = (client_name || "").trim().replace(/[\/\\:*?"<>|]/g, "").replace(/\s+/g, "_") || `pricing_${Date.now()}`;
    // HTTP headers are Latin-1 only: an ASCII fallback for `filename=` (Turkish
    // ç/ş/ğ/ı/ö/ü stripped via NFKD), plus RFC 5987 `filename*` so modern
    // browsers still get the real UTF-8 name. Otherwise Node throws
    // "Invalid character in header content" on any non-Latin1 client name.
    const asciiName = safeName.normalize("NFKD").replace(/[^\x20-\x7E]/g, "") || `pricing_${Date.now()}`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiName}.pdf"; filename*=UTF-8''${encodeURIComponent(safeName)}.pdf`
    );
    res.send(finalPdfBytes);
  } catch (e) {
    console.error("[pricing/generate]", e);
    res.status(500).json({ error: e.message });
  }
});

// Serve built frontend
const distPath = path.join(__dirname, "dist");
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath, { etag: false, lastModified: false, setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-store");
    else res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  }}));
  app.use((req, res, next) => {
    if (req.method !== "GET") return next();
    if (req.path.startsWith("/auth") || req.path.startsWith("/email") || req.path.startsWith("/contracts") || req.path.startsWith("/ml") || req.path.startsWith("/canva") || req.path.startsWith("/pricing") || req.path.startsWith("/presentations") || req.path.startsWith("/monday") || req.path.startsWith("/companies")) return next();
    res.sendFile(path.join(distPath, "index.html"));
  });
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`🔐 Sun & Sun ERP → http://localhost:${PORT}`);
  console.log(`🌐 Local network  → http://192.168.1.196:${PORT}`);
});
