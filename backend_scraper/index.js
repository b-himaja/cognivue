import express from 'express';
import bodyParser from 'body-parser';
import { chromium } from 'playwright';
import { analyzeContent, analyzeWithContext } from './detector.js';
import fs from 'fs';
import path from 'path';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import morgan from 'morgan';
import { body, validationResult } from 'express-validator';
import { createObjectCsvWriter } from 'csv-writer';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import winston from 'winston';

const app = express();
app.use(bodyParser.json({ limit: '20mb' }));
app.use(helmet());
app.use(morgan('combined'));

// logger
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [new winston.transports.Console()]
});

// rate limiter
const limiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30 // limit each IP to 30 requests per windowMs
});
app.use(limiter);

// ensure data dir
const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

// sqlite setup (open once globally)
let db;
(async () => {
  db = await open({
    filename: path.join(DATA_DIR, 'analyses.db'),
    driver: sqlite3.Database
  });
  await db.exec(`CREATE TABLE IF NOT EXISTS analyses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT,
    created_at TEXT,
    result_json TEXT
  )`);
})();

// POST /scrape  { url, options: { screenshot, saveCsv, saveDb } }
app.post(
  '/scrape',
  body('url').isURL().withMessage('url must be a valid URL'),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { url, options = {} } = req.body;
    const opts = { screenshot: true, saveCsv: false, saveDb: false, ...options };

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      logger.info({ msg: 'navigating', url });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

      const dom = await page.content();

      const pageText = await page.evaluate(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: node => {
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            const tag = parent.tagName.toLowerCase();
            if (['script', 'style', 'noscript', 'iframe'].includes(tag)) return NodeFilter.FILTER_REJECT;
            const txt = node.textContent.trim();
            if (!txt) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        let out = [];
        while (walker.nextNode()) out.push(walker.currentNode.textContent.trim());
        return out.join(' ').replace(/\s+/g, ' ');
      });

      // default checked inputs
      const defaultChecked = await page.evaluate(() => {
        const forms = [];
        document.querySelectorAll('form').forEach((form, fi) => {
          const checked = [];
          form.querySelectorAll('input,select,textarea').forEach((el) => {
            if (el.tagName.toLowerCase() === 'input') {
              const type = el.getAttribute('type') || 'text';
              if ((type === 'checkbox' || type === 'radio') && el.checked) {
                checked.push({ name: el.name || null, value: el.value || null, type, outerHTML: el.outerHTML });
              }
            }
          });
          if (checked.length) forms.push({ index: fi, checked, outerHTML: form.outerHTML.slice(0, 1000) });
        });
        return forms;
      });

      // context-aware matches
      const contexts = await page.evaluate(() => {
        const matches = [];
        const text = document.body.innerText || '';
        const keywords = [
          'limited time', 'act now', 'only left',
          'while supplies last', 'no thanks',
          'subscribe me', 'sign me up', 'hurry'
        ];
        keywords.forEach(k => {
          const re = new RegExp(k, 'i');
          if (re.test(text)) {
            document.querySelectorAll('body *').forEach(el => {
              try {
                if (el.children.length === 0 && re.test(el.innerText || '')) {
                  matches.push({
                    keyword: k,
                    tag: el.tagName.toLowerCase(),
                    text: (el.innerText || '').trim().slice(0, 200),
                    classes: (el.className || '').toString().slice(0, 200),
                    id: el.id || null,
                    outerHTML: (el.outerHTML || '').slice(0, 500)
                  });
                }
              } catch (e) {}
            });
          }
        });
        return matches;
      });

      // screenshot
      let screenshotPath = null;
      if (opts.screenshot !== false) {
        const filename = `screenshot-${Date.now()}.png`;
        const outPath = path.join(DATA_DIR, filename);
        await page.screenshot({ path: outPath, fullPage: true });
        screenshotPath = outPath;
      }

      // analysis
      const analysis = await analyzeWithContext({ url, dom, text: pageText, defaultChecked, contexts });

      // optionally save CSV
      if (opts.saveCsv) {
        const csvDir = path.join(DATA_DIR, 'csvs');
        if (!fs.existsSync(csvDir)) fs.mkdirSync(csvDir);
        const csvPath = path.join(csvDir, `analysis-${Date.now()}.csv`);
        const csvWriter = createObjectCsvWriter({
          path: csvPath,
          header: [
            { id: 'url', title: 'url' },
            { id: 'created_at', title: 'created_at' },
            { id: 'riskScore', title: 'riskScore' },
            { id: 'totalMatches', title: 'totalMatches' }
          ]
        });
        await csvWriter.writeRecords([{
          url,
          created_at: new Date().toISOString(),
          riskScore: analysis.riskScore,
          totalMatches: analysis.counts.totalMatches
        }]);
        analysis.csvPath = csvPath;
      }

      // optionally save DB
      if (opts.saveDb && db) {
        await db.run(
          'INSERT INTO analyses (url, created_at, result_json) VALUES (?, ?, ?)',
          [url, new Date().toISOString(), JSON.stringify(analysis)]
        );
        analysis.savedToDb = true;
      }

      await browser.close();

      const response = {
        url,
        domSnippet: dom.slice(0, 100000),
        textSnippet: pageText.slice(0, 3000),
        screenshotPath,
        analysis
      };
      logger.info({ msg: 'scrape_complete', url, riskScore: analysis.riskScore });
      res.json(response);
    } catch (err) {
      await browser.close().catch(() => {});
      logger.error({ msg: 'scrape_error', url, error: String(err) });
      res.status(500).json({ error: String(err) });
    }
  }
);

const port = process.env.PORT || 4000;
app.listen(port, () => console.log(`Scraper listening on http://localhost:${port}`));
