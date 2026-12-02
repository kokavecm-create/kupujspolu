require('dotenv').config();

const express = require('express');
const path = require('path');
const {randomUUID}=require('node:crypto');
const cors = require('cors');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const Stripe = require('stripe');
const { Resend } = require('resend');
const { TEST_LEAD_PREFIX, isTestLead, isTestOrder, activationInvoiceAllowed } = require('./record-mode');

const app = express();
let activation;
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_BUCKET = 'offer-files',
  PAYMENT_PROVIDER = 'test',
  BASE_URL = `http://localhost:${PORT}`,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  RESEND_API_KEY,
  EMAIL_FROM = 'Kupujspolu.sk <info@kupujspolu.sk>',
  ADMIN_EMAIL = 'info@kupujspolu.sk',
  ADMIN_SECRET = ''
} = process.env;

const WITHDRAWAL_EMAIL_TO = 'info@kupujspolu.sk';

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error('Chýba SUPABASE_URL alebo SUPABASE_SERVICE_ROLE_KEY.');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const stripe =
  STRIPE_SECRET_KEY && STRIPE_SECRET_KEY.trim()
    ? new Stripe(STRIPE_SECRET_KEY)
    : null;

const resend =
  RESEND_API_KEY && RESEND_API_KEY.trim()
    ? new Resend(RESEND_API_KEY)
    : null;

function isResendConfigured() {
  return Boolean(resend && EMAIL_FROM && ADMIN_EMAIL);
}

function sanitizeFilename(name) {
  return String(name || 'subor')
    .normalize('NFKD')
    .replace(/[^\w.\-]+/g, '_')
    .replace(/_+/g, '_');
}

function makeUploadId() {
  return `UPL-${Date.now()}`;
}

function makeLeadId() {
  return `LEAD-${Date.now()}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatCurrencyEur(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return '—';
  return new Intl.NumberFormat('sk-SK', {
    style: 'currency',
    currency: 'EUR',
    maximumFractionDigits: 2
  }).format(num);
}

function planMetaFromFee(fee) {
  return {
    fee: '129',
    amount: 12900,
    label: 'KupujSpolu.sk — Aktivácia skupinového vyjednávania',
    shortLabel: 'Aktivácia skupinového vyjednávania (129 EUR)',
    description: 'Aktivácia účasti v konkrétnom skupinovom vyjednávaní',
    serviceText: 'Poplatok je za aktiváciu účasti a vykonanie služby skupinového vyjednávania. Konkrétna zľava ani obchodný výsledok nie sú garantované.'
  };
}

function mapDbRow(row) {
  if (!row) return null;

  return {
    uploadId: row.upload_id,
    testRecord: isTestLead(row) || isTestOrder(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    znacka: row.znacka || '',
    model: row.model || '',
    cena: row.cena != null ? String(row.cena) : '',
    buyerType: row.buyer_type || '',
    fullName: row.full_name || '',
    companyName: row.company_name || '',
    ico: row.ico || '',
    dic: row.dic || '',
    icdph: row.icdph || '',
    contactPerson: row.contact_person || '',
    billingAddressStreet: row.billing_address_street || '',
    billingAddressCity: row.billing_address_city || '',
    billingAddressZip: row.billing_address_zip || '',
    email: row.email || '',
    telefon: row.telefon || '',
    billingNote: row.billing_note || '',
    fileOriginalName: row.file_original_name || '',
    fileStoragePath: row.file_storage_path || '',
    fee: row.fee || '',
    status: row.status || '',
    invoiceStatus: row.invoice_status || 'nevystavena',
    invoiceIssuedAt: row.invoice_issued_at || null,
    invoiceNumber: row.invoice_number || ''
  };
}

function customerDisplayName(row) {
  if (row.buyer_type === 'company') {
    if (row.contact_person) return row.contact_person;
    if (row.company_name) return row.company_name;
    return 'zákazník';
  }

  return row.full_name || 'zákazník';
}

function customerEntityLabel(row) {
  if (row.buyer_type === 'company') {
    return row.company_name || 'Firma / podnikateľ';
  }
  return row.full_name || 'Súkromná osoba';
}

function checkAdmin(req) {
  const secret = req.headers['x-admin-secret'];
  return Boolean(ADMIN_SECRET) && Boolean(secret) && secret === ADMIN_SECRET;
}

function requireAdmin(req, res, next) {
  if (!checkAdmin(req)) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  return next();
}

function canSetPaidFromStatus(status) {
  return status === 'pending_payment' || status === 'checkout_created';
}

function buildAdminEmailHtml(row) {
  const plan = planMetaFromFee(row.fee);
  const billingAddress = [
    row.billing_address_street,
    row.billing_address_city,
    row.billing_address_zip
  ]
    .filter(Boolean)
    .join(', ');

  return `
  <div style="margin:0;padding:0;background:#f4f7fb;">
    <div style="max-width:760px;margin:0 auto;padding:24px 12px;">
      <div style="background:#0b1220;border-radius:22px;overflow:hidden;border:1px solid #1f2a44;">
        <div style="padding:28px 28px 18px;background:linear-gradient(135deg,#08101c 0%,#10213f 100%);">
          <div style="display:inline-block;padding:8px 14px;border-radius:999px;background:#12331f;color:#dcfce7;border:1px solid #1f6b3a;font:700 12px Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;">
            Nová platená objednávka
          </div>
          <h1 style="margin:18px 0 8px;font:700 42px Arial,sans-serif;line-height:1.02;color:#ffffff;">
            Prišla nová objednávka
          </h1>
          <p style="margin:0;color:#cbd5e1;font:400 15px Arial,sans-serif;line-height:1.7;">
            Platba bola úspešne potvrdená a dopyt bol označený ako paid.
            Zákazník aktivoval účasť v konkrétnom skupinovom vyjednávaní.
          </p>
        </div>

        <div style="padding:24px 28px;background:#0f172a;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Upload ID</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.upload_id)}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Plán</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(plan.shortLabel)}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Cena služby</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(formatCurrencyEur(Number(row.fee || 0)))}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Značka / model</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.znacka)} / ${escapeHtml(row.model)}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Cena z ponuky</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(formatCurrencyEur(row.cena))}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Typ zákazníka</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${row.buyer_type === 'company' ? 'Firma / podnikateľ' : 'Súkromná osoba'}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Meno / firma</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(customerEntityLabel(row))}</td>
            </tr>
            ${row.contact_person ? `
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Kontaktná osoba</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.contact_person)}</td>
            </tr>` : ''}
            ${row.ico ? `
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">IČO</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.ico)}</td>
            </tr>` : ''}
            ${row.dic ? `
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">DIČ</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.dic)}</td>
            </tr>` : ''}
            ${row.icdph ? `
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">IČ DPH</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.icdph)}</td>
            </tr>` : ''}
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">E-mail</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.email)}</td>
            </tr>
            ${row.telefon ? `
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Telefón</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.telefon)}</td>
            </tr>` : ''}
            ${billingAddress ? `
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Fakturačná adresa</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(billingAddress)}</td>
            </tr>` : ''}
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Súbor</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.file_original_name || '—')}</td>
            </tr>
            ${row.billing_note ? `
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Poznámka</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(row.billing_note)}</td>
            </tr>` : ''}
          </table>

          <div style="margin-top:18px;padding:16px 18px;background:#0b162b;border:1px solid #23314f;border-radius:16px;">
            <div style="color:#ffffff;font:700 14px Arial,sans-serif;margin-bottom:6px;">Čo ďalej</div>
            <div style="color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.7;">
              Pokračuj v už pripravenej skupine a vykonaj dohodnuté kroky skupinového vyjednávania s relevantnými predajcami.
              Faktúra zákazníkovi má odísť spravidla do 2–3 pracovných dní.
            </div>
          </div>

          <div style="margin-top:16px;padding:14px 16px;background:#0b162b;border:1px solid #23314f;border-radius:16px;color:#cbd5e1;font:400 13px Arial,sans-serif;line-height:1.7;">
            Prevádzkovateľ nie je platiteľom DPH. Uvádzané ceny sú konečné.
          </div>
        </div>
      </div>
    </div>
  `;
}

function buildCustomerEmailHtml(row) {
  const plan = planMetaFromFee(row.fee);
  const displayName = customerDisplayName(row);

  return `
  <div style="margin:0;padding:0;background:#f4f7fb;">
    <div style="max-width:760px;margin:0 auto;padding:24px 12px;">
      <div style="background:#0b1220;border-radius:22px;overflow:hidden;border:1px solid #1f2a44;">
        <div style="padding:28px 28px 18px;background:linear-gradient(135deg,#08101c 0%,#10213f 100%);">
          <div style="display:inline-block;padding:8px 14px;border-radius:999px;background:#12331f;color:#dcfce7;border:1px solid #1f6b3a;font:700 12px Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;">
            Platba potvrdená
          </div>
          <h1 style="margin:18px 0 8px;font:700 42px Arial,sans-serif;line-height:1.02;color:#ffffff;">
            Ďakujeme, ${escapeHtml(displayName)}
          </h1>
          <p style="margin:0;color:#cbd5e1;font:400 15px Arial,sans-serif;line-height:1.7;">
            Tvoja platená aktivácia služby skupinového vyjednávania bola úspešne prijatá.
            Tvoj dopyt na nové vozidlo bol zaradený do konkrétneho vyjednávania.
          </p>
        </div>

        <div style="padding:24px 28px;background:#0f172a;">
          <div style="margin:0 0 16px;padding:16px 18px;background:#0b162b;border:1px solid #23314f;border-radius:16px;">
            <div style="color:#ffffff;font:700 15px Arial,sans-serif;margin-bottom:8px;">Prehľad prípadu</div>
            <div style="color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;">
              <div><strong style="color:#ffffff;">Upload ID:</strong> ${escapeHtml(row.upload_id)}</div>
              <div><strong style="color:#ffffff;">Značka / model:</strong> ${escapeHtml(row.znacka)} / ${escapeHtml(row.model)}</div>
              <div><strong style="color:#ffffff;">Cena z ponuky:</strong> ${escapeHtml(formatCurrencyEur(row.cena))}</div>
              <div><strong style="color:#ffffff;">Služba:</strong> ${escapeHtml(plan.shortLabel)}</div>
              <div><strong style="color:#ffffff;">Cena služby:</strong> ${escapeHtml(formatCurrencyEur(Number(row.fee || 0)))}</div>
              <div><strong style="color:#ffffff;">Stav:</strong> PAID</div>
            </div>
          </div>

          <div style="margin:0 0 16px;padding:16px 18px;background:#10213f;border:1px solid #24457b;border-radius:16px;">
            <div style="color:#ffffff;font:700 15px Arial,sans-serif;margin-bottom:8px;">Ako funguje tvoj prípad</div>
            <div style="color:#dbeafe;font:400 14px Arial,sans-serif;line-height:1.8;">
              Tvoja ponuka bude spojená s ďalšími relevantnými dopytmi na rovnakú značku alebo porovnateľnú konfiguráciu vozidla.
              Cieľom je vytvoriť silnejšiu vyjednávaciu pozíciu voči dealerom, než má jeden zákazník sám.
            </div>
          </div>

          <div style="margin:0 0 16px;padding:16px 18px;background:#0b162b;border:1px solid #23314f;border-radius:16px;">
            <div style="color:#ffffff;font:700 15px Arial,sans-serif;margin-bottom:10px;">Čo sa bude diať ďalej</div>
            <ol style="margin:0;padding-left:18px;color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;">
              <li>Potvrdíme zaradenie tvojho dopytu do relevantnej skupiny.</li>
              <li>Pri vyjednávaní použijeme údaje o požadovanom vozidle a prípadné podklady, ktoré si poskytol.</li>
              <li>Oslovíme relevantného predajcu alebo predajcov a vyhodnotíme ich odpoveď.</li>
              <li>Faktúru za službu zašleme elektronicky na e-mail uvedený pri dopyte.</li>
              <li>Výsledok vyjednávania ti doručíme elektronicky podľa obchodných podmienok.</li>
            </ol>
          </div>

          <div style="margin:0 0 16px;padding:16px 18px;background:#10213f;border:1px solid #24457b;border-radius:16px;">
            <div style="color:#ffffff;font:700 15px Arial,sans-serif;margin-bottom:8px;">Rozsah aktivácie</div>
            <div style="color:#dbeafe;font:400 14px Arial,sans-serif;line-height:1.8;">
              ${escapeHtml(plan.serviceText)}
            </div>
          </div>

          <div style="margin:0 0 16px;padding:14px 16px;background:#0b162b;border:1px solid #23314f;border-radius:16px;color:#cbd5e1;font:400 13px Arial,sans-serif;line-height:1.7;">
            Prevádzkovateľ nie je platiteľom DPH. Uvádzané ceny sú konečné.
          </div>

          <div style="color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;">
            Ak budeme potrebovať doplniť údaje alebo spresniť konfiguráciu, budeme ťa kontaktovať emailom.
            V prípade otázok nám môžeš napísať na <a href="mailto:info@kupujspolu.sk" style="color:#93c5fd;">info@kupujspolu.sk</a>.
          </div>

          <div style="margin-top:18px;padding-top:18px;border-top:1px solid #23314f;color:#94a3b8;font:400 12px Arial,sans-serif;line-height:1.8;">
            Tento email je informačný. Vozidlo nekupuješ od kupujspolu.sk.
            Kupuješ digitálnu službu spracovania ponuky, zaradenia do systému a skupinového vyjednávania.
          </div>
        </div>
      </div>
    </div>
  </div>
  `;
}

async function getStoredAttachment(row) {
  if (!row || !row.file_storage_path || !row.file_original_name) {
    return null;
  }

  try {
    const { data, error } = await supabase
      .storage
      .from(SUPABASE_BUCKET)
      .download(row.file_storage_path);

    if (error || !data) {
      console.error('Nepodarilo sa stiahnuť prílohu zo Supabase:', error);
      return null;
    }

    const arrayBuffer = await data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    return {
      filename: sanitizeFilename(row.file_original_name),
      content: buffer.toString('base64')
    };
  } catch (error) {
    console.error('getStoredAttachment error:', error);
    return null;
  }
}

async function sendAdminEmail(row) {
  if (!isResendConfigured()) {
    console.warn('Resend nie je nakonfigurovaný, admin email sa neposiela.');
    return;
  }

  const attachment = await getStoredAttachment(row);
  const payload = {
    from: EMAIL_FROM,
    to: [ADMIN_EMAIL],
    subject: `Nová platená objednávka — ${row.upload_id} — ${row.znacka} ${row.model}`,
    html: buildAdminEmailHtml(row)
  };

  if (attachment) {
    payload.attachments = [attachment];
  }

  const result = await resend.emails.send(payload);
  if (result.error) {
    throw new Error(`Resend admin email error: ${result.error.message || 'unknown error'}`);
  }
}

async function sendCustomerEmail(row) {
  if (!isResendConfigured()) {
    console.warn('Resend nie je nakonfigurovaný, zákaznícky email sa neposiela.');
    return;
  }

  if (!row.email) {
    console.warn('Chýba zákaznícky email, potvrdenie sa neposiela.');
    return;
  }

  const result = await resend.emails.send({
    from: EMAIL_FROM,
    to: [row.email],
    subject: `Potvrdenie objednávky — ${row.upload_id}`,
    html: buildCustomerEmailHtml(row)
  });

  if (result.error) {
    throw new Error(`Resend customer email error: ${result.error.message || 'unknown error'}`);
  }
}


function buildWithdrawalAdminEmailHtml(payload) {
  const submittedAt = new Date(payload.submittedAt).toLocaleString('sk-SK', {
    timeZone: 'Europe/Bratislava'
  });

  return `
  <div style="margin:0;padding:0;background:#f4f7fb;">
    <div style="max-width:760px;margin:0 auto;padding:24px 12px;">
      <div style="background:#0b1220;border-radius:22px;overflow:hidden;border:1px solid #1f2a44;">
        <div style="padding:28px 28px 18px;background:linear-gradient(135deg,#08101c 0%,#10213f 100%);">
          <div style="display:inline-block;padding:8px 14px;border-radius:999px;background:#3b1f0b;color:#fde68a;border:1px solid #92400e;font:700 12px Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;">
            Refund request
          </div>
          <h1 style="margin:18px 0 8px;font:700 38px Arial,sans-serif;line-height:1.06;color:#ffffff;">
            Žiadosť o odstúpenie od zmluvy
          </h1>
          <p style="margin:0;color:#cbd5e1;font:400 15px Arial,sans-serif;line-height:1.7;">
            Zákazník odoslal online formulár žiadosti o odstúpenie od zmluvy na kupujspolu.sk.
            Ak bol uvedený platný Upload ID, objednávka bola v admin paneli označená statusom refund_request.
          </p>
        </div>

        <div style="padding:24px 28px;background:#0f172a;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Typ žiadosti</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">Odstúpenie od zmluvy / refund_request</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Upload ID</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(payload.uploadId || 'neuvedené')}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Objednávka v adminovi</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${payload.uploadMatched ? 'nájdená a označená ako refund_request' : 'neoznačená automaticky – over objednávku a údaje manuálne'}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Meno / firma</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(payload.fullName)}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">E-mail zákazníka</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(payload.email)}</td>
            </tr>
            <tr>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#091327;color:#ffffff;font:700 14px Arial,sans-serif;">Dátum odoslania</td>
              <td style="padding:12px 14px;border:1px solid #23314f;background:#0b162b;color:#cbd5e1;font:400 14px Arial,sans-serif;">${escapeHtml(submittedAt)}</td>
            </tr>
          </table>

          <div style="margin-top:18px;padding:16px 18px;background:#0b162b;border:1px solid #23314f;border-radius:16px;">
            <div style="color:#ffffff;font:700 14px Arial,sans-serif;margin-bottom:8px;">Dôvod / doplňujúce informácie</div>
            <div style="color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;white-space:pre-wrap;">${escapeHtml(payload.reason || 'neuvedené')}</div>
          </div>

          <div style="margin-top:16px;padding:14px 16px;background:#0b162b;border:1px solid #23314f;border-radius:16px;color:#cbd5e1;font:400 13px Arial,sans-serif;line-height:1.7;">
            Refund sa nevykonal automaticky. Platbu je potrebné preveriť a prípadný refund vykonať manuálne cez Stripe Dashboard.
          </div>
        </div>
      </div>
    </div>
  </div>
  `;
}

function buildWithdrawalCustomerEmailHtml(payload) {
  return `
  <div style="margin:0;padding:0;background:#f4f7fb;">
    <div style="max-width:760px;margin:0 auto;padding:24px 12px;">
      <div style="background:#0b1220;border-radius:22px;overflow:hidden;border:1px solid #1f2a44;">
        <div style="padding:28px 28px 18px;background:linear-gradient(135deg,#08101c 0%,#10213f 100%);">
          <div style="display:inline-block;padding:8px 14px;border-radius:999px;background:#12331f;color:#dcfce7;border:1px solid #1f6b3a;font:700 12px Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;">
            Žiadosť prijatá
          </div>
          <h1 style="margin:18px 0 8px;font:700 38px Arial,sans-serif;line-height:1.06;color:#ffffff;">
            Oznámenie o odstúpení od zmluvy bolo prijaté
          </h1>
          <p style="margin:0;color:#cbd5e1;font:400 15px Arial,sans-serif;line-height:1.7;">
            Dobrý deň, ${escapeHtml(payload.fullName)}, potvrdzujeme doručenie vášho oznámenia o odstúpení od zmluvy.
          </p>
        </div>

        <div style="padding:24px 28px;background:#0f172a;">
          <div style="margin:0 0 16px;padding:16px 18px;background:#0b162b;border:1px solid #23314f;border-radius:16px;">
            <div style="color:#ffffff;font:700 15px Arial,sans-serif;margin-bottom:8px;">Prehľad žiadosti</div>
            <div style="color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;">
              <div><strong style="color:#ffffff;">Typ žiadosti:</strong> Odstúpenie od zmluvy</div>
              <div><strong style="color:#ffffff;">E-mail:</strong> ${escapeHtml(payload.email)}</div>
              <div><strong style="color:#ffffff;">Identifikátor zmluvy:</strong> ${escapeHtml(payload.uploadId || 'neuvedené')}</div>
              <div><strong>Odoslané (Europe/Bratislava):</strong> ${escapeHtml(new Date(payload.submittedAt).toLocaleString('sk-SK',{timeZone:'Europe/Bratislava'}))}</div>
              <div><strong>Meno:</strong> ${escapeHtml(payload.fullName)}</div>
              <div><strong>Oznámenie:</strong> Odstupujem od zmluvy o poskytnutí služby KupujSpolu.sk.</div>
              <div style="white-space:pre-wrap"><strong>Doplňujúce údaje:</strong> ${escapeHtml(payload.reason || '—')}</div>
            </div>
          </div>

          <div style="margin:0 0 16px;padding:16px 18px;background:#10213f;border:1px solid #24457b;border-radius:16px;">
            <div style="color:#ffffff;font:700 15px Arial,sans-serif;margin-bottom:8px;">Čo bude nasledovať</div>
            <div style="color:#dbeafe;font:400 14px Arial,sans-serif;line-height:1.8;">
              Žiadosť preveríme podľa obchodných podmienok, stavu poskytnutia platenej služby a príslušných právnych predpisov.
              O výsledku vybavenia vás budeme informovať e-mailom.
            </div>
          </div>

          <div style="color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;">
            V prípade doplňujúcich otázok nám môžete napísať na
            <a href="mailto:info@kupujspolu.sk" style="color:#93c5fd;">info@kupujspolu.sk</a>.
          </div>
        </div>
      </div>
    </div>
  </div>
  `;
}

async function markUploadAsRefundRequest(uploadId, email) {
  const normalizedUploadId = String(uploadId || '').trim();

  if (!normalizedUploadId || normalizedUploadId.startsWith('LEAD-')) return false;
  if (normalizedUploadId.startsWith('UPL-ACT-')) return activation ? await activation.noteWithdrawal(normalizedUploadId,email) : false;

  const { data, error } = await supabase
    .from('uploads')
    .update({
      status: 'refund_request',
      updated_at: new Date().toISOString()
    })
    .eq('upload_id', normalizedUploadId)
    .eq('email', email)
    .eq('status', 'paid')
    .select('upload_id')
    .maybeSingle();

  if (error) {
    throw error;
  }

  return Boolean(data && data.upload_id);
}

async function sendWithdrawalRequestEmails(payload) {
  if (!resend || !EMAIL_FROM) {
    throw new Error('Resend nie je nakonfigurovaný.');
  }

  const notice=payload.notice;
  async function sendAndMark(kind,mail){
    const field=kind+'_mail_at';if(notice[field])return;
    const r=await resend.emails.send(mail,{idempotencyKey:'ks-withdraw-'+kind+'-'+notice.id});
    if(r.error)throw Error(r.error.message||'Withdrawal email failed');
    const {error}=await supabase.from('ks_withdrawal_requests').update({[field]:new Date().toISOString()}).eq('id',notice.id);if(error)throw error;
  }
  const results=await Promise.allSettled([
    sendAndMark('customer',{from:EMAIL_FROM,to:[payload.email],subject:'Potvrdenie odstúpenia od zmluvy — KupujSpolu.sk',html:buildWithdrawalCustomerEmailHtml(payload)}),
    sendAndMark('admin',{from:EMAIL_FROM,to:[WITHDRAWAL_EMAIL_TO],subject:`Oznámenie o odstúpení od zmluvy — ${payload.uploadId || payload.email}`,html:buildWithdrawalAdminEmailHtml(payload)})
  ]);
  if(results.some(r=>r.status==='rejected'))throw Error('Oznámenie je uložené, niektorý e-mail čaká na opakované odoslanie.');
}


async function sendPaymentEmailsForUpload(uploadId) {
  const { data: row, error } = await supabase
    .from('uploads')
    .select('*')
    .eq('upload_id', uploadId)
    .single();

  if (error || !row) {
    throw new Error('Nepodarilo sa načítať údaje uploadu pre odoslanie emailov.');
  }

  await sendAdminEmail(row);
  await sendCustomerEmail(row);
}

async function updateUploadStatus(uploadId, patch) {
  const payload = {
    ...patch,
    updated_at: new Date().toISOString()
  };

  const { error } = await supabase
    .from('uploads')
    .update(payload)
    .eq('upload_id', uploadId);

  if (error) {
    throw error;
  }
}

async function findUploadIdByPaymentIntent(paymentIntentId) {
  if (!stripe || !paymentIntentId) {
    return null;
  }

  try {
    const sessions = await stripe.checkout.sessions.list({
      payment_intent: paymentIntentId,
      limit: 1
    });

    const session = sessions?.data?.[0];
    const uploadId = session?.metadata?.uploadId || null;

    if (uploadId) {
      return uploadId;
    }

    return null;
  } catch (error) {
    console.error('findUploadIdByPaymentIntent error:', error);
    return null;
  }
}

/**
 * Stripe webhook musí ísť pred express.json(),
 * inak sa rozbije verifikácia podpisu.
 */
app.post(
  '/api/stripe/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    try {
      if (!stripe) {
        return res.status(500).send('Stripe nie je nakonfigurovaný.');
      }

      if (!STRIPE_WEBHOOK_SECRET) {
        return res.status(500).send('Chýba STRIPE_WEBHOOK_SECRET.');
      }

      const signature = req.headers['stripe-signature'];
      if (!signature) {
        return res.status(400).send('Chýba Stripe signature.');
      }

      let event;
      try {
        event = stripe.webhooks.constructEvent(
          req.body,
          signature,
          STRIPE_WEBHOOK_SECRET
        );
      } catch (err) {
        console.error('Stripe webhook signature error:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
      }

      if (activation && await activation.webhook(event)) return res.json({received:true});

      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const uploadId = session.metadata?.uploadId || null;
        const fee = session.metadata?.fee || '';

        if (uploadId) {
          const { data: existingRow, error: existingError } = await supabase
            .from('uploads')
            .select('*')
            .eq('upload_id', uploadId)
            .single();

          if (existingError || !existingRow) {
            console.error('Webhook upload fetch error:', existingError);
            return res.status(404).send('Upload nebol nájdený.');
          }

          if (canSetPaidFromStatus(existingRow.status)) {
            const { error } = await supabase
              .from('uploads')
              .update({
                status: 'paid',
                fee,
                updated_at: new Date().toISOString()
              })
              .eq('upload_id', uploadId);

            if (error) {
              console.error('Supabase update after checkout.session.completed:', error);
              return res.status(500).send('Nepodarilo sa aktualizovať stav objednávky.');
            }

            try {
              await sendPaymentEmailsForUpload(uploadId);
            } catch (mailError) {
              console.error('Odoslanie emailov po platbe zlyhalo:', mailError);
            }
          }
        }
      }

      if (event.type === 'checkout.session.async_payment_failed') {
        const session = event.data.object;
        const uploadId = session.metadata?.uploadId || null;
        const fee = session.metadata?.fee || '';

        if (uploadId) {
          const { error } = await supabase
            .from('uploads')
            .update({
              status: 'payment_failed',
              fee,
              updated_at: new Date().toISOString()
            })
            .eq('upload_id', uploadId);

          if (error) {
            console.error('Supabase update after async_payment_failed:', error);
            return res.status(500).send('Nepodarilo sa aktualizovať stav objednávky.');
          }
        }
      }

      if (event.type === 'charge.refunded') {
        const charge = event.data.object;
        const paymentIntentId =
          typeof charge.payment_intent === 'string'
            ? charge.payment_intent
            : charge.payment_intent?.id || null;

        const uploadId = await findUploadIdByPaymentIntent(paymentIntentId);

        if (!uploadId) {
          console.error('Refund webhook: uploadId sa nepodarilo nájsť podľa payment_intent:', paymentIntentId);
          return res.status(200).json({ received: true, skipped: true });
        }

        const { error } = await supabase
          .from('uploads')
          .update({
            status: 'refunded',
            updated_at: new Date().toISOString()
          })
          .eq('upload_id', uploadId);

        if (error) {
          console.error('Supabase update after charge.refunded:', error);
          return res.status(500).send('Nepodarilo sa aktualizovať stav refundu.');
        }
      }

      return res.json({ received: true });
    } catch (error) {
      console.error('Stripe webhook fatal error:', error);
      return res.status(500).send('Webhook processing error.');
    }
  }
);

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.get('/api/legal/vop.pdf', (req,res)=>{res.set('Cache-Control','no-store');res.sendFile(path.join(__dirname,'legal','VOP.pdf'));});
app.get('/api/legal/odstupenie.pdf', (req,res)=>{res.set('Cache-Control','no-store');res.sendFile(path.join(__dirname,'legal','Vzor-odstupenia.pdf'));});
app.use(express.static(PUBLIC_DIR));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const allowedMimeTypes = [
      'application/pdf',
      'image/jpeg',
      'image/png'
    ];

    if (!allowedMimeTypes.includes(file.mimetype)) {
      return cb(new Error('Povolené formáty sú iba PDF, JPG a PNG.'));
    }

    cb(null, true);
  }
});

app.get('/api/verify-payment', async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({ ok: false, error: 'Stripe nie je nakonfigurovaný.' });
    }

    const sessionId = String(req.query.session_id || '').trim();
    const uploadId = String(req.query.uploadId || '').trim();

    if (!sessionId || !uploadId) {
      return res.status(400).json({ ok: false, error: 'Chýba session_id alebo uploadId.' });
    }

    if (!sessionId.startsWith('cs_')) {
      return res.status(400).json({ ok: false, error: 'Neplatné session_id.' });
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const metadataUploadId = session.metadata?.uploadId || '';

    if (metadataUploadId !== uploadId) {
      return res.status(400).json({ ok: false, error: 'Platba nepatrí k uvedenému prípadu.' });
    }

    const isPaid = session.payment_status === 'paid';
    if (isPaid && session.metadata?.ksActivation) {
      const m = await activation.refreshRefunds(await activation.finish(session));
      if (m.state !== 'paid' || ['pending','failed'].includes(m.refund_status) || m.withdrawal_requested_at) return res.status(409).json({ok:false,error:'Platba bola vrátená alebo sa spracúva refundácia.'});
      try { await activation.confirmation(m); } catch (e) { console.error('Activation confirmation pending:', e.message); }
    }
    if (!isPaid) {
      return res.status(409).json({
        ok: false,
        paid: false,
        status: session.status || '',
        paymentStatus: session.payment_status || ''
      });
    }

    const amountTotal = Number(session.amount_total || 0);
    const value = Number((amountTotal / 100).toFixed(2));
    const currency = String(session.currency || 'eur').toUpperCase();

    return res.json({
      ok: true,
      paid: true,
      uploadId,
      transactionId: session.id,
      value,
      currency,
      test: session.livemode === false
    });
  } catch (error) {
    console.error('GET /api/verify-payment error:', error);
    return res.status(400).json({ ok: false, error: 'Platbu sa nepodarilo overiť.' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    provider: PAYMENT_PROVIDER,
    env: process.env.NODE_ENV || 'development',
    resendConfigured: isResendConfigured()
  });
});

app.get('/api/uploads', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('uploads')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;

    res.json({
      uploads: (data || []).map(mapDbRow)
    });
  } catch (error) {
    console.error('GET /api/uploads error:', error);
    res.status(500).json({ error: 'Nepodarilo sa načítať zoznam uploadov.' });
  }
});

app.get('/api/upload/:id', requireAdmin, async (req, res) => {
  try {
    const uploadId = req.params.id;

    const { data, error } = await supabase
      .from('uploads')
      .select('*')
      .eq('upload_id', uploadId)
      .single();

    if (error || !data) {
      return res.status(404).json({ error: 'Upload nebol nájdený.' });
    }

    return res.json(mapDbRow(data));
  } catch (error) {
    console.error('GET /api/upload/:id error:', error);
    res.status(500).json({ error: 'Chyba servera pri načítaní detailu.' });
  }
});


// Never accept a storage path from the browser; resolve it from the authorized record.
app.get('/api/admin/attachment/:id', requireAdmin, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  try {
    const { data: row, error } = await supabase.from('uploads')
      .select('file_original_name,file_storage_path')
      .eq('upload_id', req.params.id).single();
    if (error || !row || !row.file_storage_path) {
      return res.status(404).json({ error: 'Príloha nebola nájdená.' });
    }
    const { data: file, error: storageError } = await supabase.storage
      .from(SUPABASE_BUCKET).download(row.file_storage_path);
    if (storageError || !file) {
      console.error('Admin attachment storage error:', storageError);
      return res.status(404).json({ error: 'Prílohu sa nepodarilo načítať z úložiska.' });
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    res.attachment(sanitizeFilename(row.file_original_name || 'priloha'));
    res.type('application/octet-stream');
    return res.send(buffer);
  } catch (error) {
    console.error('Admin attachment error:', error);
    return res.status(500).json({ error: 'Chyba pri sťahovaní prílohy.' });
  }
});

app.post('/api/admin/status', requireAdmin, async (req, res) => {
  try {
    const { uploadId, status } = req.body || {};

    const allowedStatuses = [
      'new',
      'verified',
      'grouping',
      'group_ready',
      'payment_sent',
      'negotiating',
      'result',
      'closed',
      'canceled'
    ];

    if (!uploadId) {
      return res.status(400).json({ error: 'Chýba uploadId.' });
    }

    if (!allowedStatuses.includes(String(status || ''))) {
      return res.status(400).json({ error: 'Neplatný status dopytu.' });
    }

    const { data: existing, error: existingError } = await supabase
      .from('uploads')
      .select('*')
      .eq('upload_id', uploadId)
      .single();

    if (existingError || !existing) {
      return res.status(404).json({ error: 'Záznam nebol nájdený.' });
    }

    // Platené objednávky nech riadi Stripe/webhook. Tento endpoint je určený pre FREE lead pipeline.
    if (!String(existing.upload_id || '').startsWith('LEAD-') || ['paid', 'checkout_created', 'pending_payment', 'payment_failed', 'refunded', 'refund_request'].includes(existing.status)) {
      return res.status(409).json({ error: 'Tento záznam je v platobnom flow a status sa tu nemení.' });
    }

    const { data, error } = await supabase
      .from('uploads')
      .update({
        status: String(status),
        updated_at: new Date().toISOString()
      })
      .eq('upload_id', uploadId)
      .select('*')
      .single();

    if (error || !data) {
      console.error('POST /api/admin/status error:', error);
      return res.status(500).json({ error: 'Status sa nepodarilo uložiť.' });
    }

    return res.json({
      ok: true,
      upload: mapDbRow(data)
    });
  } catch (error) {
    console.error('POST /api/admin/status fatal error:', error);
    return res.status(500).json({ error: 'Chyba servera pri ukladaní statusu.' });
  }
});

app.post('/api/admin/invoice', requireAdmin, async (req, res) => {
  try {
    const {
      uploadId,
      invoiceStatus,
      invoiceNumber,
      invoiceIssuedAt
    } = req.body;

    if (!uploadId) {
      return res.status(400).json({ error: 'Chýba uploadId.' });
    }

    if (String(uploadId).startsWith('LEAD-')) {
      return res.status(409).json({ error: 'Bezplatný dopyt nemá fakturáciu.' });
    }

    if (String(uploadId).startsWith('UPL-ACT-')) {
      const {data: member, error: me} = await supabase.from('ks_group_members').select('test_mode,paid_at').eq('order_id',uploadId).maybeSingle();
      if (me || !activationInvoiceAllowed(member)) return res.status(409).json({error:'TEST objednávku alebo neoverenú aktiváciu nemožno fakturovať.'});
      const {data: order, error: oe} = await supabase.from('uploads').select('status').eq('upload_id',uploadId).single();
      if (oe || !order || !['paid','refunded','refund_request'].includes(order.status)) return res.status(409).json({error:'Fakturácia je možná až po potvrdení platby.'});
    }
    const normalizedStatus =
      invoiceStatus === 'vystavena' ? 'vystavena' : 'nevystavena';

    const patch = {
      invoice_status: normalizedStatus,
      invoice_number: invoiceNumber ? String(invoiceNumber).trim() : null,
      invoice_issued_at:
        normalizedStatus === 'vystavena'
          ? (invoiceIssuedAt || new Date().toISOString())
          : null,
      updated_at: new Date().toISOString()
    };

    const { data, error } = await supabase
      .from('uploads')
      .update(patch)
      .eq('upload_id', uploadId)
      .select('*')
      .single();

    if (error || !data) {
      console.error('POST /api/admin/invoice error:', error);
      return res.status(500).json({ error: 'Nepodarilo sa uložiť stav faktúry.' });
    }

    return res.json({
      ok: true,
      upload: mapDbRow(data)
    });
  } catch (error) {
    console.error('POST /api/admin/invoice fatal error:', error);
    return res.status(500).json({ error: 'Chyba servera pri ukladaní faktúry.' });
  }
});

app.post('/api/checkout-cancel', async (req, res) => {
  try {
    const { uploadId, fee } = req.body || {};
    if (String(uploadId||'').startsWith('LEAD-') || String(uploadId||'').startsWith('UPL-ACT-')) return res.status(409).json({error:'Stav aktivácie riadi Stripe.'});

    if (!uploadId) {
      return res.status(400).json({ ok: false, error: 'Chýba uploadId.' });
    }

    const { data: existingRow, error: fetchError } = await supabase
      .from('uploads')
      .select('*')
      .eq('upload_id', uploadId)
      .single();

    if (fetchError || !existingRow) {
      return res.status(404).json({ ok: false, error: 'Upload nebol nájdený.' });
    }

    if (existingRow.status === 'paid') {
      return res.json({ ok: true, skipped: true, status: 'paid' });
    }

    if (existingRow.status === 'payment_failed') {
      return res.json({ ok: true, skipped: true, status: 'payment_failed' });
    }

    if (existingRow.status === 'refunded') {
      return res.json({ ok: true, skipped: true, status: 'refunded' });
    }

    const { error } = await supabase
      .from('uploads')
      .update({
        status: 'canceled',
        fee: fee || existingRow.fee || '',
        updated_at: new Date().toISOString()
      })
      .eq('upload_id', uploadId);

    if (error) {
      console.error('POST /api/checkout-cancel error:', error);
      return res.status(500).json({ ok: false, error: 'Nepodarilo sa uložiť cancel status.' });
    }

    return res.json({ ok: true, status: 'canceled' });
  } catch (error) {
    console.error('POST /api/checkout-cancel fatal error:', error);
    return res.status(500).json({ ok: false, error: 'Chyba servera pri ukladaní cancel statusu.' });
  }
});

app.get('/api/test-email', requireAdmin, async (req, res) => {
  try {
    if (!isResendConfigured()) {
      return res.status(500).json({
        ok: false,
        error: 'Resend nie je nakonfigurovaný.'
      });
    }

    const to = req.query.to ? String(req.query.to).trim() : ADMIN_EMAIL;

    const result = await resend.emails.send({
      from: EMAIL_FROM,
      to: [to],
      subject: 'Test email — kupujspolu.sk',
      html: `
        <div style="font-family:Arial,sans-serif;background:#f4f7fb;padding:24px;">
          <div style="max-width:640px;margin:0 auto;background:#0f172a;border:1px solid #23314f;border-radius:18px;padding:24px;">
            <h1 style="margin:0 0 12px;color:#fff;font-size:30px;">Test email z kupujspolu.sk</h1>
            <p style="margin:0 0 10px;color:#cbd5e1;line-height:1.7;">
              Ak čítaš tento email, Resend funguje správne.
            </p>
            <p style="margin:0 0 10px;color:#cbd5e1;line-height:1.7;">
              Prevádzkovateľ nie je platiteľom DPH. Uvádzané ceny sú konečné.
            </p>
            <p style="margin:0;color:#94a3b8;line-height:1.7;">
              Čas odoslania: ${escapeHtml(new Date().toISOString())}
            </p>
          </div>
        </div>
      `
    });

    if (result.error) {
      return res.status(500).json({
        ok: false,
        error: result.error.message || 'Nepodarilo sa odoslať test email.'
      });
    }

    res.json({
      ok: true,
      result
    });
  } catch (error) {
    console.error('GET /api/test-email error:', error);
    res.status(500).json({
      ok: false,
      error: error.message || 'Nepodarilo sa odoslať test email.'
    });
  }
});


app.post('/api/withdrawal-request', async (req, res) => {
  try {
    const {
      fullName,
      email,
      uploadId,
      reason,
      requestId
    } = req.body || {};

    const normalizedPayload = {
      fullName: String(fullName || '').trim().slice(0,200),
      email: String(email || '').trim().slice(0,254),
      uploadId: String(uploadId || '').trim().slice(0,200),
      reason: String(reason || '').trim().slice(0,4000),
      submittedAt: new Date().toISOString()
    };

    if (!normalizedPayload.fullName || !normalizedPayload.email) {
      return res.status(400).json({ error: 'Chýba meno alebo e-mail.' });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedPayload.email)) {
      return res.status(400).json({ error: 'E-mail nemá platný formát.' });
    }

    if (!normalizedPayload.uploadId && !normalizedPayload.reason) return res.status(400).json({error:'Uveď identifikátor zmluvy alebo údaje potrebné na jej identifikáciu.'});

    const id=typeof requestId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)?requestId:randomUUID();
    const record={id,full_name:normalizedPayload.fullName,email:normalizedPayload.email,order_id:normalizedPayload.uploadId,details:normalizedPayload.reason,submitted_at:normalizedPayload.submittedAt};
    const {error:insertError}=await supabase.from('ks_withdrawal_requests').upsert(record,{onConflict:'id',ignoreDuplicates:true});
    if(insertError)throw insertError;
    const {data:notice,error:readError}=await supabase.from('ks_withdrawal_requests').select('*').eq('id',id).single();
    if(readError||!notice)throw readError||Error('Missing notice');
    if(['full_name','email','order_id','details'].some(k=>notice[k]!==record[k]))return res.status(409).json({error:'Údaje oznámenia boli zmenené. Obnov stránku pre nové oznámenie.'});
    normalizedPayload.submittedAt=notice.submitted_at;
    const uploadMatched = notice.upload_matched || await markUploadAsRefundRequest(normalizedPayload.uploadId, normalizedPayload.email);
    const {error:matchError}=await supabase.from('ks_withdrawal_requests').update({upload_matched:uploadMatched}).eq('id',id);
    if(matchError)throw matchError;
    let mailsAccepted=true;
    try { await sendWithdrawalRequestEmails({...normalizedPayload,uploadMatched,notice}); } catch (e) { mailsAccepted=false; console.error('Withdrawal email pending:',e.message); }
    return res.json({ok:true,mailsAccepted,submittedAt:normalizedPayload.submittedAt});
  } catch (error) {
    console.error('POST /api/withdrawal-request error:', error);
    return res.status(500).json({
      error: 'Žiadosť sa nepodarilo odoslať. Skúste to prosím znova alebo nás kontaktujte emailom.'
    });
  }
});



function freeLeadTimingLabel(value) {
  const labels = {
    do_30_dni: 'Do 30 dní',
    '1_3_mesiace': '1–3 mesiace',
    '3_6_mesiacov': '3–6 mesiacov',
    neskor: 'Neskôr'
  };
  return labels[String(value || '')] || String(value || '');
}

function buildFreeLeadNote({ purchaseTiming, budget, configuration, hasOffer, note }) {
  const lines = [
    'Typ záznamu: FREE_INTEREST',
    `Plánovaný nákup: ${freeLeadTimingLabel(purchaseTiming) || '—'}`,
    `Orientačný rozpočet: ${budget ? `${budget} EUR` : 'neuvedený'}`,
    `Cenová ponuka / konfigurácia k dispozícii: ${hasOffer === 'yes' ? 'áno' : 'nie'}`,
    `Preferovaná konfigurácia: ${configuration || 'neuvedená'}`,
    `Poznámka zákazníka: ${note || '—'}`,
    'Právne potvrdenie: VOP (verzia z 30.11.2026) + Ochrana osobných údajov'
  ];
  return lines.join('\n');
}

function buildFreeLeadAdminEmailHtml(row, meta) {
  const fields = [
    ['Lead ID', row.upload_id], ['Značka / model', `${row.znacka} / ${row.model}`],
    ['Plánovaný nákup', freeLeadTimingLabel(meta.purchaseTiming)],
    ['Rozpočet', meta.budget ? formatCurrencyEur(meta.budget) : 'neuvedený'],
    ['Má ponuku', meta.hasOffer === 'yes' ? 'áno' : 'nie'], ['Meno', row.full_name],
    ['E-mail', row.email], ['Telefón', row.telefon],
    ['Príloha', row.file_original_name || 'bez prílohy'],
    ['Konfigurácia', meta.configuration || 'neuvedená'], ['Poznámka', meta.note || '—']
  ];
  const rows = fields.map(([label, value]) => `<tr><td bgcolor="#111c2f" width="34%" style="padding:10px 12px;border-bottom:1px solid #334155;color:#e2e8f0;font:700 13px Arial,sans-serif;vertical-align:top;">${escapeHtml(label)}</td><td bgcolor="#111c2f" style="padding:10px 12px;border-bottom:1px solid #334155;color:#ffffff;font:400 14px Arial,sans-serif;line-height:20px;word-break:break-word;">${escapeHtml(value || '—').replace(/\r?\n/g, '<br>')}</td></tr>`).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f7fb"><tr><td align="center" style="padding:24px 12px;">
  <!--[if mso]><table role="presentation" width="640" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;border:1px solid #334155;" bgcolor="#111c2f">
  <tr><td bgcolor="#0b1220" style="padding:24px;color:#ffffff;font-family:Arial,sans-serif;">
  <p style="margin:0 0 12px;color:#93c5fd;font-size:12px;font-weight:bold;">KUPUJSPOLU.SK · NOVÝ BEZPLATNÝ DOPYT</p>
  <h1 style="margin:0 0 12px;color:#ffffff;font:700 28px Arial,sans-serif;">${escapeHtml(row.znacka)} ${escapeHtml(row.model)}</h1>
  <p style="margin:0;color:#e2e8f0;font:400 14px Arial,sans-serif;line-height:20px;">Zákazník sa bezplatne zaregistroval. Nebola vytvorená platba ani platená objednávka.</p></td></tr>
  <tr><td bgcolor="#111c2f" style="padding:12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table></td></tr>
  </table><!--[if mso]></td></tr></table><![endif]--></td></tr></table>`;
}

function buildFreeLeadCustomerEmailHtml(row, meta) {
  return `
  <div style="margin:0;padding:0;background:#f4f7fb;">
    <div style="max-width:720px;margin:0 auto;padding:24px 12px;">
      <div style="background:#0b1220;border-radius:22px;overflow:hidden;border:1px solid #1f2a44;">
        <div style="padding:28px;background:linear-gradient(135deg,#08101c 0%,#10213f 100%);">
          <div style="display:inline-block;padding:8px 14px;border-radius:999px;background:#12331f;color:#dcfce7;border:1px solid #1f6b3a;font:700 12px Arial,sans-serif;">
            Dopyt prijatý
          </div>
          <h1 style="margin:18px 0 8px;font:700 38px Arial,sans-serif;line-height:1.05;color:#ffffff;">
            Zatiaľ nič neplatíš.
          </h1>
          <p style="margin:0;color:#cbd5e1;font:400 15px Arial,sans-serif;line-height:1.7;">
            Dobrý deň, ${escapeHtml(row.full_name || 'zákazník')}. Prijali sme váš záujem o nové vozidlo ${escapeHtml(row.znacka)} ${escapeHtml(row.model)}.
          </p>
        </div>
        <div style="padding:24px 28px;background:#0f172a;">
          <div style="padding:16px 18px;background:#0b162b;border:1px solid #23314f;border-radius:16px;color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;">
            <div><strong style="color:#fff;">Referenčné číslo:</strong> ${escapeHtml(row.upload_id)}</div>
            <div><strong style="color:#fff;">Plánovaný nákup:</strong> ${escapeHtml(freeLeadTimingLabel(meta.purchaseTiming))}</div>
          </div>
          <p style="color:#cbd5e1;font:400 14px Arial,sans-serif;line-height:1.8;">
            Dopyt zaradíme medzi podobných záujemcov. Ak sa vytvorí relevantná skupina, ozveme sa vám s ďalším postupom a možnosťou zapojiť sa do spoločného vyjednávania.
          </p>
          <p style="color:#dbeafe;font:700 14px Arial,sans-serif;line-height:1.8;">
            Samotnou registráciou nevzniká povinnosť zaplatiť 129 EUR ani inú cenu za službu.
          </p>
          <p style="color:#94a3b8;font:400 12px Arial,sans-serif;line-height:1.8;">
            Vytvorenie skupiny ani konkrétny výsledok rokovania s predajcom nie je registráciou zaručený.
          </p>
        </div>
      </div>
    </div>
  </div>`;
}

async function sendFreeLeadEmails(row, meta, uploadedFile) {
  if (!isResendConfigured()) {
    console.warn('Resend nie je nakonfigurovaný, emaily k bezplatnému dopytu sa neposielajú.');
    return;
  }

  // Pripoj už úspešne uložený súbor iba k internému e-mailu.
  const attachment = uploadedFile && Buffer.isBuffer(uploadedFile.buffer)
    ? { filename: sanitizeFilename(row.file_original_name || uploadedFile.originalname), content: uploadedFile.buffer.toString('base64') }
    : await getStoredAttachment(row);
  const adminPayload = {
    from: EMAIL_FROM,
    to: [ADMIN_EMAIL],
    subject: `Nový bezplatný dopyt — ${row.upload_id} — ${row.znacka} ${row.model}`,
    html: buildFreeLeadAdminEmailHtml(row, meta)
  };
  if (attachment) adminPayload.attachments = [attachment];
  const [adminResult, customerResult] = await Promise.all([
    resend.emails.send(adminPayload),
    resend.emails.send({
      from: EMAIL_FROM,
      to: [row.email],
      subject: `Dopyt sme prijali — ${row.znacka} ${row.model}`,
      html: buildFreeLeadCustomerEmailHtml(row, meta)
    })
  ]);

  if (adminResult.error) {
    console.error('Resend free lead admin email error:', adminResult.error);
  }
  if (customerResult.error) {
    console.error('Resend free lead customer email error:', customerResult.error);
  }
}

app.post('/api/join-interest', upload.single('offerFile'), async (req, res) => {
  let storagePath = null;

  try {
    const {
      znacka,
      model,
      purchaseTiming,
      budget,
      configuration,
      hasOffer,
      fullName,
      email,
      telefon,
      note,
      privacyAccepted
    } = req.body || {};

    const normalized = {
      znacka: String(znacka || '').trim(),
      model: String(model || '').trim(),
      purchaseTiming: String(purchaseTiming || '').trim(),
      budget: String(budget || '').trim(),
      configuration: String(configuration || '').trim(),
      hasOffer: String(hasOffer || 'no').trim(),
      fullName: String(fullName || '').trim(),
      email: String(email || '').trim(),
      telefon: String(telefon || '').trim(),
      note: String(note || '').trim()
    };

    if (
      !normalized.znacka ||
      !normalized.model ||
      !normalized.purchaseTiming ||
      !normalized.fullName ||
      !normalized.email ||
      !normalized.telefon
    ) {
      return res.status(400).json({ error: 'Vyplň všetky povinné údaje.' });
    }

    if (!['do_30_dni', '1_3_mesiace', '3_6_mesiacov', 'neskor'].includes(normalized.purchaseTiming)) {
      return res.status(400).json({ error: 'Neplatný termín plánovanej kúpy.' });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized.email)) {
      return res.status(400).json({ error: 'E-mail nemá platný formát.' });
    }

    if (privacyAccepted !== 'yes') {
      return res.status(400).json({ error: 'Chýba potvrdenie VOP a informácií o ochrane osobných údajov.' });
    }

    const numericBudget = normalized.budget ? Number(normalized.budget) : 0;
    if (!Number.isSafeInteger(numericBudget) || numericBudget < 0) {
      return res.status(400).json({ error: 'Orientačný rozpočet nemá platnú hodnotu.' });
    }

    const leadId = makeLeadId();

    if (req.file) {
      const safeFileName = sanitizeFilename(req.file.originalname);
      storagePath = `${leadId}/${Date.now()}_${safeFileName}`;

      const { error: storageError } = await supabase
        .storage
        .from(SUPABASE_BUCKET)
        .upload(storagePath, req.file.buffer, {
          contentType: req.file.mimetype,
          upsert: false
        });

      if (storageError) {
        console.error('Supabase free lead storage error:', storageError);
        return res.status(500).json({ error: 'Prílohu sa nepodarilo uložiť.' });
      }
    }

    const now = new Date().toISOString();
    const insertPayload = {
      upload_id: leadId,
      created_at: now,
      updated_at: now,
      znacka: normalized.znacka,
      model: normalized.model,
      cena: numericBudget,
      buyer_type: 'private',
      full_name: normalized.fullName,
      company_name: null,
      ico: null,
      dic: null,
      icdph: null,
      contact_person: null,
      billing_address_street: null,
      billing_address_city: null,
      billing_address_zip: null,
      email: normalized.email,
      telefon: normalized.telefon,
      billing_note: (process.env.KS_ACTIVATION_MODE === 'test' ? TEST_LEAD_PREFIX : '') + buildFreeLeadNote(normalized),
      file_original_name: req.file ? req.file.originalname : null,
      file_storage_path: storagePath,
      fee: '',
      status: 'new',
      invoice_status: 'nevystavena',
      invoice_issued_at: null,
      invoice_number: null
    };

    const { data, error } = await supabase
      .from('uploads')
      .insert(insertPayload)
      .select('*')
      .single();

    if (error) {
      console.error('Supabase free lead insert error:', error);
      if (storagePath) {
        await supabase.storage.from(SUPABASE_BUCKET).remove([storagePath]);
      }
      return res.status(500).json({ error: 'Dopyt sa nepodarilo uložiť.' });
    }

    sendFreeLeadEmails(data, normalized, req.file).catch((mailError) => {
      console.error('Odoslanie emailov k bezplatnému dopytu zlyhalo:', mailError);
    });

    return res.json({
      ok: true,
      leadId: data.upload_id,
      status: data.status
    });
  } catch (error) {
    console.error('POST /api/join-interest error:', error);
    if (storagePath) {
      try {
        await supabase.storage.from(SUPABASE_BUCKET).remove([storagePath]);
      } catch {}
    }
    return res.status(500).json({ error: 'Interná chyba servera.' });
  }
});

app.post('/api/upload-offer', upload.single('offerFile'), async (req, res) => {
  try {
    return res.status(410).json({ error: 'Pôvodný platený vstup je vypnutý. Použi bezplatný dopyt na /join.html.' });
    if (!req.file) {
      return res.status(400).json({ error: 'Nebola nahratá žiadna príloha.' });
    }

    const {
      znacka,
      model,
      cena,
      buyerType,
      fullName,
      companyName,
      ico,
      dic,
      icdph,
      contactPerson,
      billingAddressStreet,
      billingAddressCity,
      billingAddressZip,
      email,
      telefon,
      billingNote,
      fee
    } = req.body;

    if (!znacka || !model || !cena || !buyerType || !email) {
      return res.status(400).json({ error: 'Chýbajú povinné údaje.' });
    }

    if (buyerType === 'private' && !fullName) {
      return res.status(400).json({ error: 'Pri súkromnej osobe je povinné meno a priezvisko.' });
    }

    if (buyerType === 'company' && (!companyName || !ico || !contactPerson)) {
      return res.status(400).json({ error: 'Pri firme sú povinné názov firmy, IČO a kontaktná osoba.' });
    }

    const uploadId = makeUploadId();
    const safeFileName = sanitizeFilename(req.file.originalname);
    const storagePath = `${uploadId}/${Date.now()}_${safeFileName}`;

    const { error: storageError } = await supabase
      .storage
      .from(SUPABASE_BUCKET)
      .upload(storagePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false
      });

    if (storageError) {
      console.error('Supabase storage error:', storageError);
      return res.status(500).json({ error: 'Nepodarilo sa uložiť prílohu.' });
    }

    const now = new Date().toISOString();

    const insertPayload = {
      upload_id: uploadId,
      created_at: now,
      updated_at: now,
      znacka,
      model,
      cena: Number(cena),
      buyer_type: buyerType,
      full_name: fullName || null,
      company_name: companyName || null,
      ico: ico || null,
      dic: dic || null,
      icdph: icdph || null,
      contact_person: contactPerson || null,
      billing_address_street: billingAddressStreet || null,
      billing_address_city: billingAddressCity || null,
      billing_address_zip: billingAddressZip || null,
      email,
      telefon: telefon || null,
      billing_note: billingNote || null,
      file_original_name: req.file.originalname,
      file_storage_path: storagePath,
      fee: fee || '',
      status: 'pending_payment',
      invoice_status: 'nevystavena',
      invoice_issued_at: null,
      invoice_number: null
    };

    const { data, error } = await supabase
      .from('uploads')
      .insert(insertPayload)
      .select('*')
      .single();

    if (error) {
      console.error('Supabase insert error:', error);

      await supabase.storage.from(SUPABASE_BUCKET).remove([storagePath]);

      return res.status(500).json({ error: 'Nepodarilo sa uložiť údaje o ponuke.' });
    }

    res.json({
      ok: true,
      uploadId: data.upload_id
    });
  } catch (error) {
    console.error('POST /api/upload-offer error:', error);
    res.status(500).json({ error: 'Interná chyba servera.' });
  }
});

app.post('/api/create-checkout-session', (req,res) => res.status(410).json({error:'Platba je dostupná iba cez individuálnu aktivačnú výzvu.'}));

activation = require('./activation').installActivation({app,supabase,stripe,resend,requireAdmin,escapeHtml,sendAdminEmail,BASE_URL,EMAIL_FROM,ADMIN_EMAIL,STRIPE_SECRET_KEY,upload,SUPABASE_BUCKET,sanitizeFilename});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint neexistuje.' });
});

app.use((err, req, res, next) => {
  console.error('Unhandled middleware error:', err);

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Súbor je príliš veľký. Maximum je 10 MB.' });
    }

    if (err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: 'Je povolená iba jedna príloha.' });
    }
  }

  return res.status(400).json({ error: err.message || 'Nastala chyba pri spracovaní požiadavky.' });
});

app.listen(PORT, () => {
  console.log(`Server beží na ${BASE_URL}`);
});