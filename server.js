// ============================================================
// server.js – Kauf & Pfand AS Backend
// Funktionen:
//   1. E-Mail-Versand mit Rechnungs-PDF (Nodemailer)
//   2. Stripe-Zahlungsabwicklung (Kreditkarte + Klarna)
// ============================================================

require('dotenv').config()   // Lädt Werte aus der .env-Datei in process.env

const express    = require('express')
const nodemailer = require('nodemailer')
const bodyParser = require('body-parser')
const cors       = require('cors')
const fs         = require('fs')
const path       = require('path')
const { MongoClient } = require('mongodb')
const crypto = require('crypto')

const STRIPE_KEY_PLACEHOLDER = 'sk_test_HIER_DEINEN_STRIPE_SECRET_KEY_EINFUEGEN'
const stripeKey = process.env.STRIPE_SECRET_KEY || STRIPE_KEY_PLACEHOLDER
const stripe    = require('stripe')(stripeKey)

// ============================================================
// DATENBANK: MongoDB Atlas – zentrale Speicherung für den
// Online Shop UND alle Admin-Daten, damit ALLE Geräte (PC, Handy,
// verschiedene Browser) denselben, aktuellen Stand sehen, statt
// dass jedes Gerät seine eigene, getrennte Kopie hat.
// ============================================================
const MONGODB_URI = process.env.MONGODB_URI || ''
// WICHTIG: 'settings' (Preise + Admin-Zugangsdaten) und 'visits' (Statistik) stehen
// absichtlich NICHT in dieser Liste, damit sie nicht über die allgemeine, offene
// Daten-Schnittstelle (/api/data/...) les- oder überschreibbar sind. Sie sind nur
// über ihre eigenen, dedizierten Endpunkte erreichbar.
const DATA_COLLECTIONS = ['products', 'orders', 'shopOrders', 'requests', 'appointments', 'messages', 'reviews', 'chatQuestions']
const collections = {}  // z.B. collections.products, collections.orders, ...

async function connectToDatabase() {
  if (!MONGODB_URI) {
    console.warn('⚠️  MONGODB_URI ist nicht gesetzt – Daten werden NICHT zentral gespeichert!')
    return
  }
  try {
    const client = new MongoClient(MONGODB_URI)
    await client.connect()
    const db = client.db('kaufas')
    for (const name of DATA_COLLECTIONS) {
      collections[name] = db.collection(name)
    }
    collections.settings = db.collection('settings')
    collections.visits   = db.collection('visits')
    collections.sessions = db.collection('sessions')
    collections.priceAlerts = db.collection('priceAlerts')
    try { await collections.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }) } catch (e) {}
    // Besuchsdaten nach ca. 13 Monaten automatisch löschen (Datensparsamkeit)
    try {
      await collections.visits.createIndex({ ts: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 400 })
      await collections.visits.createIndex({ h: 1, ts: -1 })
    } catch (e) { console.warn('Index für Besuchsstatistik konnte nicht angelegt werden:', e.message) }
    console.log('✅ Mit MongoDB verbunden – Produkte, Bestellungen, Anfragen & Termine werden zentral gespeichert.')
  } catch (err) {
    console.error('❌ MongoDB-Verbindung fehlgeschlagen:', err.message)
  }
}

const app = express()
app.set('trust proxy', 1)   // Render liegt hinter einem Proxy: so sehen wir die echte Besucher-IP

// ============================================================
// ADMIN-ANMELDUNG ABSICHERN
// Alle Admin-Funktionen (Bestellungen lesen, Preise/Kleinanzeigen ändern, Statistik ...)
// verlangen ein Anmelde-Token, das es nur nach erfolgreichem Login (inkl. Sicherheitscode)
// gibt. Ohne gültiges Token antwortet der Server mit "401 Nicht angemeldet".
// ============================================================
const sha256 = (x) => crypto.createHash('sha256').update(String(x)).digest('hex')
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000   // 12 Stunden
const PENDING_2FA_MS   = 5 * 60 * 1000         // 5 Minuten für Schritt 2 (Sicherheitscode)

async function createSession(kind, ms, extra = {}) {
  const token = crypto.randomBytes(32).toString('hex')
  await collections.sessions.insertOne({ h: sha256(token), kind, expiresAt: new Date(Date.now() + ms), ...extra })
  return token
}
async function findSession(token, kind) {
  if (!collections.sessions || !/^[a-f0-9]{64}$/.test(token || '')) return null
  return collections.sessions.findOne({ h: sha256(token), kind, expiresAt: { $gt: new Date() } })
}
function bearerToken(req) {
  const m = (req.headers.authorization || '').match(/^Bearer ([a-f0-9]{64})$/)
  return m ? m[1] : null
}
async function isAdminRequest(req) {
  try { return !!(await findSession(bearerToken(req), 'admin')) } catch (e) { return false }
}
async function requireAdmin(req, res, next) {
  try {
    if (!collections.sessions) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
    if (await isAdminRequest(req)) return next()
    return res.status(401).json({ ok: false, code: 'AUTH', error: 'Nicht angemeldet bzw. Sitzung abgelaufen. Bitte neu anmelden.' })
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) })
  }
}

// Schutz gegen automatisches Passwort-/Code-Raten: zu viele Fehlversuche -> 15 Minuten Pause
const failStore = new Map()
const FAIL_WINDOW_MS = 15 * 60 * 1000, FAIL_MAX = 10
function isBlocked(req) {
  const e = failStore.get(req.ip)
  if (!e) return false
  if (Date.now() - e.first > FAIL_WINDOW_MS) { failStore.delete(req.ip); return false }
  return e.count >= FAIL_MAX
}
function noteFailure(req) {
  const e = failStore.get(req.ip)
  if (!e || Date.now() - e.first > FAIL_WINDOW_MS) failStore.set(req.ip, { count: 1, first: Date.now() })
  else e.count++
}
function clearFailures(req) { failStore.delete(req.ip) }
const BLOCKED_MSG = 'Zu viele Fehlversuche. Bitte in 15 Minuten erneut versuchen.'

// Stripe Webhook braucht raw body – muss VOR bodyParser kommen
// und ist explizit auf diesen einen Pfad beschränkt, damit der
// globale JSON-Parser weiter unten ihn NICHT nochmal anfasst.
app.use('/stripe-webhook', express.raw({ type: 'application/json' }))

app.use(cors())
// WICHTIG: /stripe-webhook hier ausschließen, sonst überschreibt
// der JSON-Parser den rohen Buffer, den Stripe zur Signaturprüfung braucht.
app.use((req, res, next) => {
  if (req.path === '/stripe-webhook') return next()
  bodyParser.json({ limit: '20mb' })(req, res, next)
})

// (Statische Auslieferung des Server-Ordners wurde bewusst entfernt: die Website liegt bei Netlify,
// und so kann niemand den Quellcode/Projektdateien des Servers abrufen.)


// ============================================================
// HILFSFUNKTIONEN: Benachrichtigung, Verschlüsselung, Missbrauchsschutz
// ============================================================
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

// An diese Adresse gehen Benachrichtigungen und Datensicherungen:
// 1) NOTIFY_EMAIL (Render-Umgebungsvariable), 2) die im Admin hinterlegte E-Mail, 3) SMTP_USER
async function getNotifyEmail() {
  if (process.env.NOTIFY_EMAIL) return process.env.NOTIFY_EMAIL
  try {
    const cred = collections.settings && await collections.settings.findOne({ _key: 'adminCredentials' })
    if (cred && cred.email) return cred.email
  } catch (e) {}
  return process.env.SMTP_USER || ''
}
async function notifyAdmin(subject, htmlBody) {
  try {
    if (typeof transporter === 'undefined' || !transporter) return
    const to = await getNotifyEmail()
    if (!to) return
    await transporter.sendMail({
      from: 'Kauf & Pfand AS <no-reply@kauf-as.at>', to, subject,
      html: `<div style="font-family:Arial,sans-serif;max-width:560px">${htmlBody}
        <p style="margin-top:18px"><a href="https://kauf-as.at/admin" style="background:#4169e1;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Zum Admin-Bereich</a></p></div>`
    })
  } catch (err) { console.error('Benachrichtigung konnte nicht gesendet werden:', err.message) }
}

// Verschlüsselung der IBAN in Bestellungen (AES-256-GCM). Aktiv, sobald in Render die
// Umgebungsvariable DATA_ENCRYPTION_KEY gesetzt ist (beliebiger langer, geheimer Text).
const ENC_KEY = process.env.DATA_ENCRYPTION_KEY ? crypto.createHash('sha256').update(process.env.DATA_ENCRYPTION_KEY).digest() : null
function encField(v) {
  if (!ENC_KEY || typeof v !== 'string' || !v || v.startsWith('enc:v1:')) return v
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv)
  const d = Buffer.concat([c.update(v, 'utf8'), c.final()])
  return 'enc:v1:' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + d.toString('base64')
}
function decField(v) {
  if (typeof v !== 'string' || !v.startsWith('enc:v1:') || !ENC_KEY) return v
  try {
    const [, , ivb, tagb, db] = v.split(':')
    const d = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(ivb, 'base64'))
    d.setAuthTag(Buffer.from(tagb, 'base64'))
    return Buffer.concat([d.update(Buffer.from(db, 'base64')), d.final()]).toString('utf8')
  } catch (e) { return v }
}
const ORDER_COLLECTIONS = ['orders', 'shopOrders']
function protectOrder(item) { if (item && item.customer && item.customer.iban) item.customer.iban = encField(item.customer.iban); return item }
function revealOrder(item) { if (item && item.customer && item.customer.iban) item.customer.iban = decField(item.customer.iban); return item }

// Einfacher Missbrauchsschutz pro IP-Adresse (zählt Anfragen im 15-Minuten-Fenster)
function makeLimiter(max, windowMs = 15 * 60 * 1000) {
  const store = new Map()
  return (req) => {
    const now = Date.now(), e = store.get(req.ip)
    if (!e || now - e.first > windowMs) { store.set(req.ip, { count: 1, first: now }); return false }
    e.count++
    return e.count > max
  }
}
const appendLimited = makeLimiter(40), lookupLimited = makeLimiter(20), publicWriteLimited = makeLimiter(15)
const MAX_APPEND_CHARS = { orders: 18e6, shopOrders: 18e6, requests: 18e6, appointments: 2e4, messages: 5e4 }

// Zustand merken: wurde zu dieser Bestellung schon benachrichtigt?
function describeNew(collection, item) {
  const c = item.customer || {}
  const name = esc(c.name || item.customerName || '–')
  const contact = esc([c.email || item.customerEmail, c.phone || item.customerPhone].filter(Boolean).join(' · '))
  if (collection === 'shopOrders' || (collection === 'orders' && String(item.orderId || '').startsWith('SHOP-')))
    return { subject: `🛍️ Neue Shop-Bestellung ${item.orderId} (${item.total} €)`, html: `<h2>Neue Shop-Bestellung</h2><p><b>${esc(item.orderId)}</b> – ${esc(item.total)} €</p><p>Kunde: ${name}<br>${contact}</p>` }
  if (collection === 'orders') return { subject: `🆕 Neuer Ankauf-Auftrag ${item.orderId} (${item.total} €)`, html: `<h2>Neuer Ankauf-Auftrag</h2><p><b>${esc(item.orderId)}</b> – ${esc(item.total)} €</p><p>Kunde: ${name}<br>${contact}</p>` }
  if (collection === 'requests') {
    const kind = item.mode === 'pfand' ? 'Pfandleihe-Anfrage' : 'Anfrage'
    return { subject: `❓ Neue ${kind}: ${item.model || item.item || ''}`.trim(), html: `<h2>Neue ${kind}</h2><p>${esc(item.model || item.item || '')}</p><p>Kunde: ${name}<br>${contact}</p>${item.description ? `<p>${esc(item.description)}</p>` : ''}` }
  }
  if (collection === 'appointments') return { subject: `📅 Neue Terminanfrage ${esc(item.requestedDate || '')} ${esc(item.requestedTime || '')}`, html: `<h2>Neue Terminanfrage</h2><p>${esc(item.requestedDate)} ${esc(item.requestedTime)}</p><p>Kunde: ${name}<br>${contact}</p>${item.note ? `<p>${esc(item.note)}</p>` : ''}` }
  if (collection === 'messages') return { subject: `✉️ Neue Nachricht: ${item.subject || ''}`, html: `<h2>Neue Nachricht über die Website</h2><p><b>${esc(item.subject)}</b></p><p>Von: ${esc(item.from)} &lt;${esc(item.fromEmail)}&gt;</p><p>${esc(item.message)}</p>` }
  return null
}

// ============================================================
// PRODUKT-API: Zentrale Kleinanzeigen-Verwaltung für den Online
// Shop. Ersetzt die bisherige rein lokale localStorage-Speicherung.
// ============================================================

// Alle Produkte abrufen (für Shop-Besucher und Admin gleichermaßen)
app.get('/api/products', async (req, res) => {
  if (!collections.products) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const products = await collections.products.find({}).sort({ createdAtTs: -1 }).toArray()
    res.json({ ok: true, products })
  } catch (err) {
    console.error('/api/products GET Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Neues Produkt anlegen (Admin: "Kleinanzeige erstellen")
app.post('/api/products', requireAdmin, async (req, res) => {
  if (!collections.products) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const product = req.body
    if (!product.id) return res.status(400).json({ ok: false, error: 'Produkt-ID fehlt' })
    await collections.products.insertOne(product)
    res.json({ ok: true, product })
  } catch (err) {
    console.error('/api/products POST Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Produkt aktualisieren (Admin bearbeitet, oder automatische Deaktivierung nach Verkauf)
app.put('/api/products/:id', requireAdmin, async (req, res) => {
  if (!collections.products) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const updates = req.body
    delete updates._id  // MongoDB verwaltet _id selbst, nie von außen überschreiben
    const result = await collections.products.updateOne({ id: req.params.id }, { $set: updates })
    if (result.matchedCount === 0) return res.status(404).json({ ok: false, error: 'Produkt nicht gefunden' })
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/products PUT Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Kompletten Kleinanzeigen-Bestand synchronisieren (wird automatisch von der
// Website aufgerufen, sobald sich im Admin-Bereich etwas an den Produkten ändert –
// ersetzt den kompletten Bestand in der Datenbank durch den aktuellen Stand)
app.post('/api/products/sync', requireAdmin, async (req, res) => {
  if (!collections.products) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const products = Array.isArray(req.body.products) ? req.body.products : []
    const cleaned = products.map(p => {
      const copy = { ...p }
      delete copy._id  // MongoDB vergibt eigene _id, nie von außen übernehmen
      return copy
    })

    // SICHERHEITSSPERRE: Niemals den kompletten Bestand löschen, wenn die
    // eingehende Liste leer ist, aber in der Datenbank noch echte Einträge
    // liegen. Das verhindert, dass ein Fehler im Browser (z.B. Server war
    // kurz nicht erreichbar, Browserdaten wurden geleert) versehentlich
    // alle Kleinanzeigen löscht. Ein "alles leeren" muss über gezieltes
    // einzelnes Löschen erfolgen, nie über diesen Sammel-Endpunkt.
    const currentCount = await collections.products.countDocuments({})
    if (cleaned.length === 0 && currentCount > 0) {
      console.warn(`⚠️  Sync abgelehnt: leere Produktliste erhalten, aber ${currentCount} Produkte in der Datenbank vorhanden. Nichts gelöscht.`)
      return res.status(409).json({ ok: false, error: `Sicherheitssperre: leere Liste erhalten, aber ${currentCount} Produkte vorhanden. Aus Sicherheitsgründen wurde nichts gelöscht.` })
    }
    // Zweite Stufe: auch bei einem Rückgang um mehr als die Hälfte lieber
    // vorsichtshalber ablehnen, statt möglicherweise unvollständige lokale
    // Daten als "neuen kompletten Bestand" zu übernehmen.
    if (currentCount >= 4 && cleaned.length < currentCount / 2) {
      console.warn(`⚠️  Sync abgelehnt: nur ${cleaned.length} von bisher ${currentCount} Produkten erhalten (mehr als die Hälfte fehlt). Nichts gelöscht.`)
      return res.status(409).json({ ok: false, error: `Sicherheitssperre: nur ${cleaned.length} von ${currentCount} Produkten erhalten - das sieht nach unvollständigen Daten aus. Aus Sicherheitsgründen wurde nichts geändert. Bitte Seite neu laden und erneut versuchen.` })
    }

    await collections.products.deleteMany({})
    if (cleaned.length > 0) await collections.products.insertMany(cleaned)
    processPriceAlerts(cleaned).catch(e => console.error('Preisalarm-Fehler:', e.message))
    res.json({ ok: true, count: cleaned.length })
  } catch (err) {
    console.error('/api/products/sync Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Einzelnes Produkt löschen (Admin)
app.delete('/api/products/:id', requireAdmin, async (req, res) => {
  if (!collections.products) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const result = await collections.products.deleteOne({ id: req.params.id })
    if (result.deletedCount === 0) return res.status(404).json({ ok: false, error: 'Produkt nicht gefunden' })
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/products DELETE Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// ============================================================
// GENERISCHE DATEN-API: für Bestellungen (Ankauf & Shop), Anfragen
// und Termine. Funktioniert nach demselben Prinzip wie die Produkt-API
// oben, aber wiederverwendbar für mehrere Datentypen statt für jeden
// einzeln Code zu duplizieren. Erlaubt sind nur die Sammlungen aus
// DATA_COLLECTIONS (siehe oben) - alles andere wird abgelehnt.
// ============================================================
function getCollectionOr404(req, res) {
  const name = req.params.collection
  if (!DATA_COLLECTIONS.includes(name)) {
    res.status(404).json({ ok: false, error: 'Unbekannter Datentyp: ' + name })
    return null
  }
  if (!collections[name]) {
    res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
    return null
  }
  return collections[name]
}

// Kompletten Bestand eines Datentyps abrufen
app.get('/api/data/:collection', requireAdmin, async (req, res) => {
  const col = getCollectionOr404(req, res)
  if (!col) return
  try {
    let items = await col.find({}).toArray()
    if (ORDER_COLLECTIONS.includes(req.params.collection)) items = items.map(revealOrder)
    res.json({ ok: true, items })
  } catch (err) {
    console.error(`/api/data/${req.params.collection} GET Fehler:`, err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Kompletten Bestand eines Datentyps synchronisieren (ersetzt alles
// durch den aktuellen Stand aus dem Browser - wird automatisch
// aufgerufen, sobald sich im Admin-Bereich etwas ändert)
app.post('/api/data/:collection/sync', requireAdmin, async (req, res) => {
  const col = getCollectionOr404(req, res)
  if (!col) return
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : []
    const cleaned = items.map(item => {
      const copy = { ...item }
      delete copy._id
      if (ORDER_COLLECTIONS.includes(req.params.collection)) { if (copy.customer) copy.customer = { ...copy.customer }; protectOrder(copy) }
      return copy
    })

    // NEUES VERFAHREN (Zusammenführen statt Ersetzen): Der Admin-Browser meldet zusätzlich, welche
    // Einträge er beim Laden kannte ("knownIds"). Der Server speichert/aktualisiert alle gesendeten
    // Einträge und löscht NUR solche, die der Admin kannte und jetzt nicht mehr sendet. Einträge, die
    // erst NACH dem Laden eingegangen sind (z.B. neue Kundenbestellung), bleiben dadurch immer erhalten.
    if (Array.isArray(req.body.knownIds)) {
      const keyField = ORDER_COLLECTIONS.includes(req.params.collection) ? 'orderId' : 'id'
      const incomingIds = new Set()
      let upserted = 0
      for (const item of cleaned) {
        const k = item[keyField]
        if (k === undefined || k === null || k === '') continue
        incomingIds.add(String(k))
        await col.replaceOne({ [keyField]: item[keyField] }, item, { upsert: true })
        upserted++
      }
      const known = req.body.knownIds.map(String)
      const toDelete = known.filter(id => !incomingIds.has(id))
      if (toDelete.length >= 5 && toDelete.length > known.length * 0.5) {
        console.warn(`⚠️  Sync für "${req.params.collection}" abgelehnt: würde ${toDelete.length} von ${known.length} Einträgen löschen.`)
        return res.status(409).json({ ok: false, error: `Sicherheitssperre: es sollten ${toDelete.length} von ${known.length} Einträgen gelöscht werden. Bitte einzeln löschen.` })
      }
      let deleted = 0
      if (toDelete.length) deleted = (await col.deleteMany({ [keyField]: { $in: toDelete } })).deletedCount || 0
      return res.json({ ok: true, count: upserted, deleted })
    }

    // ÄLTERES VERFAHREN (nur falls eine alte Seiten-Version ohne "knownIds" sendet): kompletter Ersatz mit
    // Sicherheitssperre: nie den kompletten Bestand löschen, wenn eine leere oder stark unvollständige
    // Liste ankommt, aber echte Daten vorhanden sind.
    const currentCount = await col.countDocuments({})
    if (cleaned.length === 0 && currentCount > 0) {
      console.warn(`⚠️  Sync für "${req.params.collection}" abgelehnt: leere Liste erhalten, aber ${currentCount} Einträge vorhanden. Nichts gelöscht.`)
      return res.status(409).json({ ok: false, error: `Sicherheitssperre: leere Liste erhalten, aber ${currentCount} Einträge vorhanden. Nichts wurde gelöscht.` })
    }
    if (currentCount >= 4 && cleaned.length < currentCount / 2) {
      console.warn(`⚠️  Sync für "${req.params.collection}" abgelehnt: nur ${cleaned.length} von ${currentCount} Einträgen erhalten. Nichts gelöscht.`)
      return res.status(409).json({ ok: false, error: `Sicherheitssperre: nur ${cleaned.length} von ${currentCount} Einträgen erhalten - sieht nach unvollständigen Daten aus. Nichts wurde geändert.` })
    }

    await col.deleteMany({})
    if (cleaned.length > 0) await col.insertMany(cleaned)
    res.json({ ok: true, count: cleaned.length })
  } catch (err) {
    console.error(`/api/data/${req.params.collection}/sync Fehler:`, err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// EIN einzelnes neues Element hinzufügen, OHNE den restlichen Bestand
// zu berühren. Wichtig für Kunden, die eine neue Bestellung/Anfrage/
// Terminanfrage abschicken: der Browser des Kunden kennt nie den
// kompletten Bestand aller anderen Kunden, deshalb darf hier NICHT
// der komplette Datensatz ersetzt werden (siehe /sync oben, die ist
// nur für den Admin-Bereich gedacht, wo der volle Bestand vorher
// geladen wurde).
const CUSTOMER_APPEND = ['orders', 'shopOrders', 'requests', 'appointments', 'messages']
app.post('/api/data/:collection/append', async (req, res) => {
  const col = getCollectionOr404(req, res)
  if (!col) return
  try {
    // Kunden dürfen nur neue Bestellungen/Anfragen/Termine anlegen - keine Produkte
    if (!CUSTOMER_APPEND.includes(req.params.collection) && !(await isAdminRequest(req))) {
      return res.status(401).json({ ok: false, code: 'AUTH', error: 'Nicht erlaubt.' })
    }
    const admin = await isAdminRequest(req)
    if (!admin && appendLimited(req)) return res.status(429).json({ ok: false, error: 'Zu viele Anfragen. Bitte später erneut versuchen.' })
    const item = { ...req.body.item }
    delete item._id
    const coll = req.params.collection
    if (!admin) {
      const size = JSON.stringify(item).length
      if (!item || typeof item !== 'object' || size > (MAX_APPEND_CHARS[coll] || 2e4)) return res.status(413).json({ ok: false, error: 'Eintrag zu groß.' })
    }
    if (ORDER_COLLECTIONS.includes(coll)) { if (item.customer) item.customer = { ...item.customer }; protectOrder(item) }
    await col.insertOne(item)

    // Kunden-Bestellungen im Shop: gekaufte Artikel SOFORT serverseitig als verkauft markieren
    // (nicht mehr vom Browser abhängig). Kreditkarte/Klarna: erst nach bestätigter Zahlung (Webhook).
    if (coll === 'shopOrders' && item.status !== 'pending_payment' && Array.isArray(item.items) && collections.products) {
      for (const it of item.items) {
        if (it && it.id) await collections.products.updateOne({ id: it.id, published: { $ne: false } }, { $set: { published: false, soldAt: new Date().toLocaleString('de-DE'), soldOrder: item.orderId } })
      }
    }
    // E-Mail an den Inhaber (nicht für noch unbezahlte Kreditkarten-/Klarna-Bestellungen, nicht doppelt für Shop-Spiegel in "orders")
    const skip = item.status === 'pending_payment' || coll === 'messages' || (coll === 'orders' && String(item.orderId || '').startsWith('SHOP-'))
    if (!admin && !skip) { const d = describeNew(coll, item); if (d) notifyAdmin(d.subject, d.html) }
    res.json({ ok: true })
  } catch (err) {
    console.error(`/api/data/${req.params.collection}/append Fehler:`, err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// EIN einzelnes vorhandenes Element aktualisieren (z.B. Kunde kommt
// von der Stripe-Zahlung zurück und seine EIGENE Bestellung muss auf
// "bezahlt" gesetzt werden) - berührt keine anderen Einträge.
app.post('/api/data/:collection/update-one', async (req, res) => {
  const col = getCollectionOr404(req, res)
  if (!col) return
  try {
    const { idField, idValue, updates } = req.body
    if (!idField || idValue === undefined) {
      return res.status(400).json({ ok: false, error: 'idField/idValue fehlt' })
    }
    const cleanUpdates = { ...updates }
    delete cleanUpdates._id
    // Nicht angemeldete Besucher (Kunden) dürfen nur ganz bestimmte Felder ändern:
    // z.B. "Artikel verkauft" oder den Zahlungs-/Stornostatus der EIGENEN Bestellung.
    if (!(await isAdminRequest(req))) {
      // Kunden dürfen NUR ihre Bestellung stornieren bzw. einen Zahlungsabbruch melden.
      // "Bezahlt" setzt ausschließlich der Server nach Bestätigung durch Stripe (Webhook);
      // Produkte werden nicht mehr vom Browser verändert.
      const allowed = { orders: ['status', 'cancelledAt'], shopOrders: ['status', 'cancelledAt'] }[req.params.collection] || []
      const keys = Object.keys(cleanUpdates)
      if (!keys.length || keys.some(k => !allowed.includes(k))) {
        return res.status(401).json({ ok: false, code: 'AUTH', error: 'Nicht erlaubt.' })
      }
      if (!['storniert', 'payment_cancelled'].includes(cleanUpdates.status)) {
        return res.status(401).json({ ok: false, code: 'AUTH', error: 'Nicht erlaubt.' })
      }
      if (idField !== 'orderId') return res.status(400).json({ ok: false, error: 'Ungültiges Suchfeld.' })
      // Bereits bezahlte/versendete Bestellungen können Kunden nicht mehr selbst ändern
      const existing = await col.findOne({ orderId: idValue })
      if (existing && existing.paymentStatus === 'paid' && cleanUpdates.status === 'payment_cancelled') {
        return res.status(409).json({ ok: false, error: 'Bereits bezahlt.' })
      }
    }
    const result = await col.updateOne({ [idField]: idValue }, { $set: cleanUpdates })
    res.json({ ok: true, matched: result.matchedCount })
  } catch (err) {
    console.error(`/api/data/${req.params.collection}/update-one Fehler:`, err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// ============================================================
// PREISE (Gold/Silber/Handys/Konsolen): ein einzelnes zentrales
// Objekt statt einer Liste - eigene, einfache Endpunkte dafür.
// Damit sieht jeder Kunde auf jedem Gerät sofort die aktuellen,
// vom Admin festgelegten Ankaufspreise, statt dass sie nur im
// Browser des Admins gespeichert bleiben.
// ============================================================
app.get('/api/prices', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const doc = await collections.settings.findOne({ _key: 'prices' })
    if (!doc) return res.json({ ok: true, prices: null })
    const { _id, _key, ...prices } = doc
    res.json({ ok: true, prices })
  } catch (err) {
    console.error('/api/prices GET Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

app.post('/api/prices', requireAdmin, async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const prices = req.body.prices || {}
    delete prices._id
    await collections.settings.updateOne(
      { _key: 'prices' },
      { $set: { _key: 'prices', ...prices } },
      { upsert: true }
    )
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/prices POST Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// ============================================================
// GESUNDHEITS-CHECK (für einen kostenlosen Überwachungsdienst, der den Server wach hält)
// ============================================================
app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }))

// ============================================================
// "MEINE BESTELLUNG": Kunde fragt mit Bestellnummer + E-Mail den Status ab.
// Nur wenn beides zusammenpasst, werden (wenige, unkritische) Angaben zurückgegeben.
// ============================================================
app.post('/api/order-status', async (req, res) => {
  try {
    if (lookupLimited(req)) return res.status(429).json({ ok: false, error: 'Zu viele Abfragen. Bitte in einigen Minuten erneut versuchen.' })
    const orderId = String((req.body && req.body.orderId) || '').trim().slice(0, 60)
    const email = String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 200)
    const notFound = { ok: false, error: 'Zu diesen Angaben wurde keine Bestellung gefunden. Bitte Bestellnummer und E-Mail-Adresse prüfen.' }
    if (!orderId || !email || !collections.orders) return res.json(notFound)
    let doc = await collections.shopOrders.findOne({ orderId })
    if (!doc) doc = await collections.orders.findOne({ orderId })
    const docEmail = doc && String((doc.customer && doc.customer.email) || doc.customerEmail || '').trim().toLowerCase()
    if (!doc || !docEmail || docEmail !== email) return res.json(notFound)
    res.json({ ok: true, order: {
      orderId: doc.orderId, kind: String(doc.orderId).startsWith('SHOP-') ? 'shop' : 'ankauf',
      date: doc.date, total: doc.total, status: doc.status, paymentStatus: doc.paymentStatus || null,
      trackingNumber: doc.trackingNumber || null, carrier: doc.carrier || null,
      payoutMethodLabel: doc.payoutMethodLabel || null,
      items: (doc.items || []).map(i => ({ name: i.name, price: i.price }))
    } })
  } catch (err) {
    console.error('/api/order-status Fehler:', err)
    res.status(500).json({ ok: false, error: 'Abfrage derzeit nicht möglich.' })
  }
})

// ============================================================
// BEWERTUNGEN: Kunden senden Bewertungen ein, sie erscheinen erst nach Freigabe durch den Admin.
// Öffentlich lesbar sind nur freigegebene Bewertungen (ohne E-Mail o.ä.).
// ============================================================
app.get('/api/reviews/approved', async (req, res) => {
  if (!collections.reviews) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const list = await collections.reviews.find({ approved: true }).toArray()
    res.json({ ok: true, reviews: list.map(r => ({ id: r.id, productId: r.productId, name: r.name, rating: r.rating, text: r.text, date: r.date })) })
  } catch (err) { res.status(500).json({ ok: false, error: String(err) }) }
})
app.post('/api/reviews', async (req, res) => {
  if (!collections.reviews) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    if (publicWriteLimited(req)) return res.status(429).json({ ok: false, error: 'Zu viele Einsendungen. Bitte später erneut versuchen.' })
    const b = req.body || {}
    const rating = parseInt(b.rating, 10)
    const text = String(b.text || '').trim().slice(0, 1000)
    const productId = String(b.productId || '').trim().slice(0, 60)
    const name = String(b.name || 'Kunde').trim().slice(0, 60) || 'Kunde'
    if (!productId || !text || !(rating >= 1 && rating <= 5)) return res.status(400).json({ ok: false, error: 'Bitte Sterne und Text angeben.' })
    const review = { id: 'REV-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'), productId, name, rating, text, date: new Date().toLocaleString('de-DE'), ts: Date.now(), approved: false }
    await collections.reviews.insertOne({ ...review })
    notifyAdmin('⭐ Neue Bewertung wartet auf Freigabe', `<h2>Neue Bewertung (${rating} von 5 Sternen)</h2><p>${esc(name)}: ${esc(text)}</p><p>Bitte im Admin-Bereich unter Online Shop → Bewertungen freigeben oder löschen.</p>`)
    res.json({ ok: true })
  } catch (err) { console.error('/api/reviews Fehler:', err); res.status(500).json({ ok: false, error: String(err) }) }
})

// ============================================================
// CHATBOT: Fragen, die der Bot nicht beantworten konnte, werden ANONYM gespeichert (nur Text, kein Bezug zur Person)
// ============================================================
app.post('/api/chat-question', async (req, res) => {
  if (!collections.chatQuestions) return res.json({ ok: false })
  try {
    if (publicWriteLimited(req)) return res.json({ ok: false })
    const text = String((req.body && req.body.text) || '').trim().slice(0, 300)
    if (text.length < 3) return res.json({ ok: false })
    await collections.chatQuestions.insertOne({ id: 'CQ-' + Date.now() + '-' + crypto.randomBytes(2).toString('hex'), text, ts: Date.now(), date: new Date().toLocaleString('de-DE') })
    res.json({ ok: true })
  } catch (err) { res.json({ ok: false }) }
})

// ============================================================
// PREISALARM: Kunde lässt sich EINMALIG per E-Mail benachrichtigen, wenn ein Artikel günstiger wird.
// Die Adresse wird nur dafür verwendet und nach dem Versand der Mail gelöscht.
// ============================================================
app.post('/api/price-alert', async (req, res) => {
  if (!collections.priceAlerts) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    if (publicWriteLimited(req)) return res.status(429).json({ ok: false, error: 'Zu viele Anfragen. Bitte später erneut versuchen.' })
    const email = String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 200)
    const productId = String((req.body && req.body.productId) || '').trim().slice(0, 60)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Bitte eine gültige E-Mail-Adresse eingeben.' })
    const product = await collections.products.findOne({ id: productId })
    if (!product || product.published === false) return res.status(404).json({ ok: false, error: 'Dieser Artikel ist nicht mehr verfügbar.' })
    const exists = await collections.priceAlerts.findOne({ productId, email })
    if (!exists) await collections.priceAlerts.insertOne({ productId, email, name: product.name, priceAtSignup: Number(product.price), createdAt: new Date() })
    res.json({ ok: true })
  } catch (err) { console.error('/api/price-alert Fehler:', err); res.status(500).json({ ok: false, error: String(err) }) }
})
async function processPriceAlerts(products) {
  if (!collections.priceAlerts || typeof transporter === 'undefined' || !transporter) return
  const alerts = await collections.priceAlerts.find({}).toArray()
  const byId = new Map(products.map(p => [p.id, p]))
  for (const a of alerts) {
    const p = byId.get(a.productId)
    if (!p || p.published === false || !(Number(p.price) < Number(a.priceAtSignup))) continue
    try {
      await transporter.sendMail({
        from: 'Kauf & Pfand AS <no-reply@kauf-as.at>', to: a.email,
        subject: `Preis gesenkt: ${p.name}`,
        html: `<div style="font-family:Arial,sans-serif;max-width:520px"><h2>Der Preis ist gesunken!</h2>
          <p><b>${esc(p.name)}</b></p>
          <p><span style="text-decoration:line-through;color:#888">${Number(a.priceAtSignup).toFixed(2)} €</span> &nbsp; <b style="color:#e74c3c;font-size:1.3em">${Number(p.price).toFixed(2)} €</b></p>
          <p><a href="https://kauf-as.at/online-shop" style="background:#d4a574;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Jetzt im Online Shop ansehen</a></p>
          <p style="font-size:12px;color:#888">Du erhältst diese einmalige Nachricht, weil du dich für einen Preisalarm eingetragen hast. Deine E-Mail-Adresse wurde danach gelöscht.</p></div>`
      })
      await collections.priceAlerts.deleteOne({ productId: a.productId, email: a.email })
    } catch (e) { console.error('Preisalarm-Mail fehlgeschlagen:', e.message) }
  }
}

// ============================================================
// DATENSICHERUNG: Download per Knopf (Admin) + automatische E-Mail einmal pro Woche.
// Zugangsdaten und Sitzungen sind NIE enthalten.
// ============================================================
function stripLarge(v) {
  if (typeof v === 'string') return v.length > 20000 ? '[Bild/Datei für die E-Mail-Sicherung entfernt]' : v
  if (Array.isArray(v)) return v.map(stripLarge)
  if (v && typeof v === 'object' && !(v instanceof Date)) { const o = {}; for (const k of Object.keys(v)) o[k] = stripLarge(v[k]); return o }
  return v
}
async function buildBackup({ includeImages, reveal }) {
  const out = { createdAt: new Date().toISOString(), version: 1, includesImages: !!includeImages, collections: {} }
  for (const name of DATA_COLLECTIONS) {
    if (!collections[name]) continue
    let items = (await collections[name].find({}).toArray()).map(x => { const c = { ...x }; delete c._id; return c })
    if (reveal && ORDER_COLLECTIONS.includes(name)) items = items.map(c => { if (c.customer) c.customer = { ...c.customer }; return revealOrder(c) })
    out.collections[name] = includeImages ? items : items.map(stripLarge)
  }
  const pub = await collections.settings.findOne({ _key: 'publicSettings' })
  out.publicSettings = (pub && pub.values) || {}
  const pr = await collections.settings.findOne({ _key: 'prices' })
  if (pr) { const { _id, _key, ...rest } = pr; out.prices = rest }
  return out
}
app.get('/api/backup', requireAdmin, async (req, res) => {
  try {
    const backup = await buildBackup({ includeImages: req.query.images !== '0', reveal: true })
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Content-Disposition', `attachment; filename="backup-kauf-as-${new Date().toISOString().slice(0, 10)}.json"`)
    res.send(JSON.stringify(backup, null, 1))
  } catch (err) { console.error('/api/backup Fehler:', err); res.status(500).json({ ok: false, error: String(err) }) }
})
async function sendBackupEmail(force) {
  if (!collections.settings || typeof transporter === 'undefined' || !transporter) return { ok: false, error: 'E-Mail-Versand nicht eingerichtet.' }
  const meta = await collections.settings.findOne({ _key: 'backupMeta' })
  const last = meta && meta.lastEmailAt ? new Date(meta.lastEmailAt).getTime() : 0
  if (!force && Date.now() - last < 7 * 24 * 60 * 60 * 1000) return { ok: true, skipped: true }
  const to = await getNotifyEmail()
  if (!to) return { ok: false, error: 'Keine Empfänger-Adresse hinterlegt.' }
  const backup = await buildBackup({ includeImages: false, reveal: false })
  const day = new Date().toISOString().slice(0, 10)
  await transporter.sendMail({
    from: 'Kauf & Pfand AS <no-reply@kauf-as.at>', to,
    subject: `Datensicherung Kauf & Pfand AS (${day})`,
    text: 'Anbei die automatische Datensicherung (ohne Fotos, IBAN verschlüsselt, ohne Zugangsdaten). Bitte die Datei an einem sicheren Ort aufbewahren. Eine vollständige Sicherung mit Fotos kannst du im Admin-Bereich unter Verwaltung → Datensicherung herunterladen.',
    attachments: [{ filename: `backup-kauf-as-${day}.json`, content: JSON.stringify(backup), contentType: 'application/json' }]
  })
  await collections.settings.updateOne({ _key: 'backupMeta' }, { $set: { _key: 'backupMeta', lastEmailAt: new Date().toISOString() } }, { upsert: true })
  return { ok: true }
}
app.post('/api/backup/email-now', requireAdmin, async (req, res) => {
  try { res.json(await sendBackupEmail(true)) } catch (err) { console.error('Backup-Mail Fehler:', err); res.status(500).json({ ok: false, error: String(err) }) }
})
function startBackupScheduler() {
  const run = () => sendBackupEmail(false).catch(e => console.error('Wöchentliche Sicherung fehlgeschlagen:', e.message))
  setTimeout(run, 90 * 1000)
  setInterval(run, 60 * 60 * 1000)
}

// ============================================================
// ÖFFENTLICHE EINSTELLUNGEN (Bankverbindung & Zahlungsarten, WhatsApp-Nummer,
// Design, Shop-Kategorien): vom Admin festgelegt, von JEDEM Besucher benötigt.
// Lesen darf jeder (Kunden sehen z.B. die Bankdaten beim Bezahlen), ändern nur
// der angemeldete Admin. Nur diese bekannten Schlüssel werden akzeptiert.
// ============================================================
const PUBLIC_SETTING_KEYS = ['paymentSettings', 'shopWhatsapp', 'shopCategories', 'siteTheme', 'siteThemeCustom', 'companyInfo', 'pawnTerms', 'tickerSettings']
app.get('/api/settings/public', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const doc = await collections.settings.findOne({ _key: 'publicSettings' })
    res.json({ ok: true, settings: (doc && doc.values) || {} })
  } catch (err) {
    console.error('/api/settings/public GET Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})
app.post('/api/settings/public', requireAdmin, async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const incoming = (req.body && req.body.settings) || {}
    const set = {}
    for (const key of PUBLIC_SETTING_KEYS) {
      if (typeof incoming[key] === 'string' && incoming[key].length <= 200000) set['values.' + key] = incoming[key]
    }
    if (!Object.keys(set).length) return res.json({ ok: true, saved: 0 })
    // Jeder Schlüssel einzeln: ein teilweise gesendeter Satz überschreibt nie die übrigen Einstellungen
    await collections.settings.updateOne({ _key: 'publicSettings' }, { $set: { _key: 'publicSettings', ...set } }, { upsert: true })
    res.json({ ok: true, saved: Object.keys(set).length })
  } catch (err) {
    console.error('/api/settings/public POST Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// ============================================================
// ADMIN-ZUGANGSDATEN (Benutzername, Passwort, Sicherheitscode,
// E-Mail, Telefonnummer) - zentral in der Datenbank, damit sie von
// JEDEM Gerät aus gelten. WICHTIG: Das Passwort wird niemals im
// Klartext gespeichert oder an den Browser zurückgeschickt - nur
// ein sicherer "Hash" (eine Art Fingerabdruck) wird gespeichert,
// und der Vergleich beim Login passiert komplett auf dem Server.
// ============================================================
function hashPassword(password, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(password, useSalt, 64).toString('hex')
  return { hash, salt: useSalt }
}
function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt)
  // Zeitkonstanter Vergleich, um sogenannte "Timing-Angriffe" zu erschweren
  const a = Buffer.from(hash, 'hex')
  const b = Buffer.from(expectedHash, 'hex')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

const DEFAULT_ADMIN_USERNAME = 'admin'
const DEFAULT_ADMIN_PASSWORD = 'admin123'

async function getAdminCredentials() {
  if (!collections.settings) return null
  const doc = await collections.settings.findOne({ _key: 'adminCredentials' })
  if (!doc) {
    // Noch nie eingerichtet -> Standard-Zugangsdaten als erste, echte Werte anlegen
    const { hash, salt } = hashPassword(DEFAULT_ADMIN_PASSWORD)
    const initial = {
      _key: 'adminCredentials', username: DEFAULT_ADMIN_USERNAME,
      passwordHash: hash, passwordSalt: salt,
      twoFactorCode: '', email: '', phone: '', isDefault: true
    }
    await collections.settings.insertOne(initial)
    return initial
  }
  return doc
}

app.post('/api/admin/login', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    if (isBlocked(req)) return res.status(429).json({ ok: false, error: BLOCKED_MSG })
    const { username, password } = req.body
    const cred = await getAdminCredentials()
    if (!cred || username !== cred.username || !verifyPassword(password || '', cred.passwordSalt, cred.passwordHash)) {
      noteFailure(req)
      return res.json({ ok: false, error: 'Benutzername oder Passwort falsch.' })
    }
    if (cred.twoFactorCode) {
      // Schritt 2 nötig: kurzlebiges Zwischen-Token, das NUR zusammen mit dem Sicherheitscode gilt
      const pendingToken = await createSession('pending2fa', PENDING_2FA_MS, { attempts: 0 })
      return res.json({ ok: true, needs2FA: true, pendingToken })
    }
    clearFailures(req)
    const token = await createSession('admin', ADMIN_SESSION_MS)
    res.json({ ok: true, needs2FA: false, token })
  } catch (err) {
    console.error('/api/admin/login Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

app.post('/api/admin/verify-2fa', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    if (isBlocked(req)) return res.status(429).json({ ok: false, error: BLOCKED_MSG })
    const { code, pendingToken } = req.body
    const pending = await findSession(pendingToken, 'pending2fa')
    if (!pending) return res.json({ ok: false, error: 'Anmeldung abgelaufen. Bitte Benutzername und Passwort erneut eingeben.', expired: true })
    if ((pending.attempts || 0) >= 5) {
      await collections.sessions.deleteOne({ h: pending.h })
      return res.json({ ok: false, error: 'Zu viele falsche Codes. Bitte neu anmelden.', expired: true })
    }
    const cred = await getAdminCredentials()
    if (!cred || !cred.twoFactorCode || (code || '') !== cred.twoFactorCode) {
      noteFailure(req)
      await collections.sessions.updateOne({ h: pending.h }, { $inc: { attempts: 1 } })
      return res.json({ ok: false, error: 'Sicherheitscode falsch.' })
    }
    await collections.sessions.deleteOne({ h: pending.h })
    clearFailures(req)
    const token = await createSession('admin', ADMIN_SESSION_MS)
    res.json({ ok: true, token })
  } catch (err) {
    console.error('/api/admin/verify-2fa Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

app.post('/api/admin/logout', async (req, res) => {
  try {
    const t = bearerToken(req)
    if (t && collections.sessions) await collections.sessions.deleteOne({ h: sha256(t) })
  } catch (e) {}
  res.json({ ok: true })
})

// Zugangsdaten ändern - verlangt IMMER das aktuelle Passwort, damit nicht
// irgendjemand mit Zugriff auf die Adresse einfach die Zugangsdaten überschreiben kann.
app.post('/api/admin/change-credentials', requireAdmin, async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const { currentPassword, newUsername, newPassword, new2fa, email, phone, removeTwoFactor } = req.body
    const cred = await getAdminCredentials()
    if (isBlocked(req)) return res.status(429).json({ ok: false, error: BLOCKED_MSG })
    if (!cred || !verifyPassword(currentPassword || '', cred.passwordSalt, cred.passwordHash)) {
      noteFailure(req)
      return res.json({ ok: false, error: 'Aktuelles Passwort ist falsch.' })
    }
    const updates = {}
    if (newUsername) updates.username = newUsername
    if (newPassword) {
      const { hash, salt } = hashPassword(newPassword)
      updates.passwordHash = hash
      updates.passwordSalt = salt
      updates.isDefault = false
    }
    if (new2fa) updates.twoFactorCode = new2fa
    if (removeTwoFactor) updates.twoFactorCode = ''
    if (email) updates.email = email
    if (phone) updates.phone = phone
    await collections.settings.updateOne({ _key: 'adminCredentials' }, { $set: updates })
    // Nach Änderung der Zugangsdaten alle bestehenden Anmeldungen beenden (neu anmelden nötig)
    await collections.sessions.deleteMany({ kind: 'admin' })
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/admin/change-credentials Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// "Zugang vergessen"-Ablauf: Identität über E-Mail + Sicherheitscode (+ Telefon,
// falls hinterlegt) bestätigen, dann NEUEN Benutzernamen/Passwort setzen -
// alles serverseitig geprüft, das aktuelle Passwort wird dafür NICHT benötigt.
app.post('/api/admin/forgot-password', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    if (isBlocked(req)) return res.status(429).json({ ok: false, error: BLOCKED_MSG })
    const { email, code, phone, newUsername, newPassword } = req.body
    const cred = await getAdminCredentials()
    if (!cred || !cred.email || !cred.twoFactorCode) {
      return res.json({ ok: false, error: 'Konto-Wiederherstellung ist nicht eingerichtet.' })
    }
    if ((email || '').trim().toLowerCase() !== cred.email.trim().toLowerCase()) {
      noteFailure(req); return res.json({ ok: false, error: 'E-Mail-Adresse stimmt nicht überein.' })
    }
    if ((code || '').trim() !== cred.twoFactorCode) {
      noteFailure(req); return res.json({ ok: false, error: 'Sicherheitscode ist nicht korrekt.' })
    }
    if (cred.phone) {
      const normalize = s => (s || '').replace(/[\s\-()]/g, '')
      if (normalize(phone) !== normalize(cred.phone)) {
        noteFailure(req); return res.json({ ok: false, error: 'Telefonnummer stimmt nicht überein.' })
      }
    }
    if (!newUsername && !newPassword) {
      return res.json({ ok: false, error: 'Bitte neuen Benutzernamen und/oder neues Passwort angeben.' })
    }
    const updates = {}
    if (newUsername) updates.username = newUsername
    if (newPassword) {
      const { hash, salt } = hashPassword(newPassword)
      updates.passwordHash = hash
      updates.passwordSalt = salt
    }
    if (newPassword) updates.isDefault = false
    await collections.settings.updateOne({ _key: 'adminCredentials' }, { $set: updates })
    await collections.sessions.deleteMany({ kind: 'admin' })
    clearFailures(req)
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/admin/forgot-password Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Öffentliche, ungefährliche Teilinfos abrufen (z.B. um im Admin-Bereich
// anzuzeigen, OB eine E-Mail/Telefonnummer/2FA hinterlegt ist) - gibt NIE
// das Passwort oder den vollen Sicherheitscode zurück.
app.get('/api/admin/status', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const cred = await getAdminCredentials()
    const out = { ok: true, hasEmail: !!cred.email, hasPhone: !!cred.phone, has2FA: !!cred.twoFactorCode }
    // Benutzername und Standard-Passwort-Warnung nur für angemeldete Admins
    if (await isAdminRequest(req)) { out.username = cred.username; out.isDefault = !!cred.isDefault }
    res.json(out)
  } catch (err) {
    console.error('/api/admin/status Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// ============================================================
// BESUCHER-STATISTIK (datenschutzfreundlich, ohne Cookies/ohne Speicherung im Browser):
// Der Server bildet aus IP-Adresse + Browser-Kennung + einem GEHEIMEN, TÄGLICH WECHSELNDEN Salz
// einen Kurzwert (Hash). Gespeichert wird NUR dieser Kurzwert mit Datum - nie die IP-Adresse.
// Weil das Salz täglich wechselt, kann niemand einen Besucher über mehrere Tage wiedererkennen.
// Pro Gerät wird höchstens ein Besuch pro 30 Minuten gezählt.
// ============================================================
const STATS_SECRET = process.env.STATS_SECRET || process.env.DATA_ENCRYPTION_KEY || crypto.randomBytes(16).toString('hex')
const viennaDay = (d = new Date()) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Vienna' })
function visitorHash(req, day) {
  const salt = crypto.createHash('sha256').update(STATS_SECRET + '|' + day).digest('hex')
  return crypto.createHash('sha256').update(salt + '|' + (req.ip || '') + '|' + (req.headers['user-agent'] || '')).digest('hex').slice(0, 32)
}
app.post('/api/track-visit', async (req, res) => {
  if (!collections.visits) return res.json({ ok: false })
  try {
    const now = new Date(), day = viennaDay(now), h = visitorHash(req, day)
    // Nur wenn der Besucher dem Statistik-Cookie zugestimmt hat, sendet der Browser eine zufällige Cookie-ID (vid)
    const vidRaw = req.body && req.body.vid
    const vid = (typeof vidRaw === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(vidRaw)) ? vidRaw : null
    const since = new Date(now.getTime() - 30 * 60 * 1000)
    const recent = await collections.visits.findOne(vid ? { vid, ts: { $gte: since } } : { h, ts: { $gte: since } })
    if (!recent) {
      // Hat der Besucher soeben erst zugestimmt? Dann den eben anonym gezählten Besuch mit der Cookie-ID verknüpfen (kein Doppelzählen)
      const anon = vid ? await collections.visits.findOne({ h, ts: { $gte: since } }) : null
      if (anon && !anon.vid) await collections.visits.updateOne({ _id: anon._id }, { $set: { vid } })
      else { const doc = { h, day, ts: now }; if (vid) doc.vid = vid; await collections.visits.insertOne(doc) }
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/track-visit Fehler:', err)
    res.json({ ok: false })
  }
})

// Statistik: Mit Cookie-Einwilligung zählt jede Person über Tage hinweg nur einmal (exakt);
// ohne Einwilligung zählt jedes Gerät pro Tag einmal (Wochen-/Monatszahl = Summe der Tage).
app.get('/api/stats', requireAdmin, async (req, res) => {
  if (!collections.visits) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const since30 = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    const docs = await collections.visits.find({ ts: { $gte: since30 } }).toArray()
    const dayKey = (offset) => viennaDay(new Date(Date.now() - offset * 24 * 60 * 60 * 1000))
    const calc = (n) => {
      const days = new Set(Array.from({ length: n }, (_, i) => dayKey(i)))
      const vids = new Set(), anonPerDay = new Map(); let visits = 0
      for (const d of docs) {
        if (!days.has(d.day)) continue
        visits++
        if (d.vid) vids.add(d.vid)
        else { if (!anonPerDay.has(d.day)) anonPerDay.set(d.day, new Set()); anonPerDay.get(d.day).add(d.h) }
      }
      let daily = 0; anonPerDay.forEach(set => { daily += set.size })
      return { unique: vids.size + daily, uniqueCookie: vids.size, uniqueDaily: daily, visits }
    }
    const perDay = []
    for (let i = 13; i >= 0; i--) {
      const k = dayKey(i), keys = new Set()
      docs.forEach(d => { if (d.day === k) keys.add(d.vid ? 'v:' + d.vid : 'h:' + d.h) })
      if (keys.size) perDay.push({ date: k, unique: keys.size })
    }
    res.json({ ok: true, day: calc(1), week: calc(7), month: calc(30), perDay })
  } catch (err) {
    console.error('/api/stats Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// ============================================================
// STARTUP-PRÜFUNG: Warnt laut und deutlich, falls der Stripe-Key
// noch der Platzhalter ist – Kreditkarten-/Klarna-Zahlungen würden
// sonst für JEDEN Kunden fehlschlagen, ohne dass es auffällt.
// ============================================================
function checkStripeKeyConfigured() {
  if (stripeKey === STRIPE_KEY_PLACEHOLDER) {
    console.log('')
    console.log('🔴🔴🔴 WARNUNG: Kein echter Stripe-Key gesetzt! 🔴🔴🔴')
    console.log('   Kreditkarten- und Klarna-Zahlungen werden für ALLE Kunden fehlschlagen.')
    console.log('   Bitte STRIPE_SECRET_KEY in der .env-Datei eintragen und den Server neu starten.')
    console.log('   Key holen unter: https://dashboard.stripe.com/apikeys')
    console.log('')
    return false
  }
  if (!stripeKey.startsWith('sk_test_') && !stripeKey.startsWith('sk_live_')) {
    console.log('')
    console.log('🟠 WARNUNG: STRIPE_SECRET_KEY sieht ungültig aus (muss mit sk_test_ oder sk_live_ beginnen).')
    console.log('')
    return false
  }
  const mode = stripeKey.startsWith('sk_live_') ? 'ECHTBETRIEB (sk_live_)' : 'TESTMODUS (sk_test_)'
  console.log(`✅ Stripe-Key gültig erkannt – ${mode}`)
  return true
}

// ============================================================
// E-MAIL TRANSPORTER
// ============================================================
let transporter
;(async () => {
  try {
    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      transporter = nodemailer.createTransport({
        host:   process.env.SMTP_HOST || 'smtp.example.com',
        port:   Number(process.env.SMTP_PORT || 587),
        secure: false,
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      })
      console.log('✅ SMTP aus Umgebungsvariablen geladen')
    } else {
      console.log('⚠️  Kein SMTP konfiguriert – erstelle Ethereal-Testkonto')
      const testAccount = await nodemailer.createTestAccount()
      transporter = nodemailer.createTransport({
        host:   'smtp.ethereal.email',
        port:   587,
        secure: false,
        auth: { user: testAccount.user, pass: testAccount.pass }
      })
      console.log('✅ Ethereal-Testkonto erstellt:', testAccount.user)
    }
  } catch (err) {
    console.error('❌ Fehler beim Erstellen des Mail-Transporters:', err)
    process.exit(1)
  }
})()

// ============================================================
// HILFSFUNKTION: Bestätigungs-E-Mail senden
// ============================================================
async function sendConfirmationEmail(order, subject, textBody) {
  if (!transporter) return
  const to = order.customer?.email
  if (!to) return

  const dataUrl = order.invoicePdfDataUrl || order.orderPdfDataUrl
  const attachments = []

  if (dataUrl && dataUrl.startsWith('data:')) {
    const m = dataUrl.match(/^data:(.+);base64,(.*)$/)
    if (m) {
      attachments.push({
        filename:    `${order.orderId || 'bestellung'}_rechnung.pdf`,
        content:     Buffer.from(m[2], 'base64'),
        contentType: m[1]
      })
      // Lokale Kopie speichern
      try {
        const dir = path.join(__dirname, 'tests')
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(
          path.join(dir, `${order.orderId || 'bestellung'}_rechnung.pdf`),
          Buffer.from(m[2], 'base64')
        )
      } catch (e) {
        console.error('Konnte PDF nicht lokal speichern:', e.message)
      }
    }
  }

  try {
    const info = await transporter.sendMail({
      from:    'Kauf & Pfand AS <no-reply@kauf-as.at>',
      to,
      subject: subject || `Bestellbestätigung ${order.orderId} – Pfand AS`,
      text:    textBody,
      attachments
    })
    console.log('✅ E-Mail gesendet:', info.messageId)
    const preview = nodemailer.getTestMessageUrl(info)
    if (preview) console.log('   Vorschau (Ethereal):', preview)
  } catch (err) {
    console.error('❌ E-Mail-Fehler:', err.message)
  }
}

// ============================================================
// ROUTE: Ankauf-Bestätigung per E-Mail senden (an Kunden, die
// Ware verkauft haben)
// ============================================================
app.post('/send-order', async (req, res) => {
  try {
    const order = req.body
    const payoutLine = order.payoutMethodLabel
      ? `Auszahlungsart:  ${order.payoutMethodLabel}${order.voucherAmount ? ` (Gutschrift: ${order.voucherAmount} €)` : ''}\n`
      : ''
    const payoutText = order.payoutMethod === 'vor_ort'
      ? `Sie haben eine Vor-Ort-Übergabe gewählt – bitte vereinbaren Sie über unsere Website oder telefonisch einen Termin, falls noch nicht geschehen.\n\n`
      : `Wir prüfen Ihre Ware und überweisen die Ankaufssumme nach erfolgreicher Prüfung ` +
        `auf das von Ihnen angegebene Konto.\n\n`
    const text  =
      `Guten Tag ${order.customer?.name || ''},\n\n` +
      `vielen Dank für Ihren Verkauf bei Kauf & Pfand AS!\n\n` +
      `Auftragsnummer: ${order.orderId}\n` +
      `Datum:          ${order.date}\n` +
      payoutLine +
      `Ankaufssumme:   ${order.total} €\n\n` +
      payoutText +
      `Möchten Sie den Auftrag stornieren? Antworten Sie einfach auf diese E-Mail mit Ihrer ` +
      `Auftragsnummer, wir kümmern uns umgehend darum.\n\n` +
      `Bei Fragen: info@kauf-as.at\n\n` +
      `Mit freundlichen Grüßen\nIhr Kauf & Pfand AS Team`

    await sendConfirmationEmail(order, `Auftragsbestätigung ${order.orderId} – Kauf & Pfand AS`, text)
    res.json({ ok: true })
  } catch (err) {
    console.error('/send-order Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})


// ============================================================
// ROUTE: Versand-Benachrichtigung an Kunden im Online Shop
// Wird ausgelöst, sobald der Admin im Bestellbereich Sendungs-
// nummer + Lieferant einträgt und "Als verschickt markieren"
// klickt. Enthält KEIN PDF, nur die Versanddaten im Text.
// ============================================================
app.post('/send-shipping-notification', requireAdmin, async (req, res) => {
  try {
    const { orderId, customer, items, trackingNumber, carrier } = req.body
    const to = customer?.email
    if (!to) {
      return res.status(400).json({ ok: false, error: 'Keine E-Mail-Adresse für diesen Kunden hinterlegt.' })
    }
    if (!transporter) {
      return res.status(500).json({ ok: false, error: 'Kein E-Mail-Transporter konfiguriert.' })
    }

    const itemsList = (items || []).map(it => `  • ${it.name}`).join('\n')

    const text =
      `Guten Tag ${customer?.name || ''},\n\n` +
      `gute Nachrichten! Ihre Bestellung ${orderId} bei Kauf & Pfand AS wurde soeben versendet.\n\n` +
      `Lieferant:       ${carrier}\n` +
      `Sendungsnummer:  ${trackingNumber}\n\n` +
      (itemsList ? `Artikel:\n${itemsList}\n\n` : '') +
      `Sie können die Sendung mit der Sendungsnummer direkt beim Lieferanten (${carrier}) verfolgen.\n\n` +
      `Bei Fragen: info@kauf-as.at\n\n` +
      `Mit freundlichen Grüßen\nIhr Kauf & Pfand AS Team`

    const info = await transporter.sendMail({
      from:    'Kauf & Pfand AS <no-reply@kauf-as.at>',
      to,
      subject: `Ihre Bestellung ${orderId} wurde versendet – ${carrier}`,
      text
    })
    console.log('✅ Versand-E-Mail gesendet:', info.messageId)
    const preview = nodemailer.getTestMessageUrl(info)
    if (preview) console.log('   Vorschau (Ethereal):', preview)

    res.json({ ok: true })
  } catch (err) {
    console.error('/send-shipping-notification Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})


// ============================================================
// KLARNA – Checkout Session über Stripe
// Stripe unterstützt Klarna als Zahlungsmethode nativ.
// Klarna ist in Österreich (AT) vollständig verfügbar.
// Das Geld landet – genau wie bei Kreditkarte – auf deinem
// Stripe-Konto und wird von dort auf dein Bankkonto überwiesen.
// ============================================================
app.post('/create-klarna-session', async (req, res) => {
  try {
    if (stripeKey === STRIPE_KEY_PLACEHOLDER) {
      return res.status(500).json({ ok: false, error: 'Zahlungssystem ist noch nicht eingerichtet (kein Stripe-Key hinterlegt). Bitte den Shop-Betreiber kontaktieren.' })
    }
    const { orderId, items, customer, total } = req.body

    if (!items || !items.length) {
      return res.status(400).json({ ok: false, error: 'Keine Artikel übergeben' })
    }

    if (!customer?.email) {
      return res.status(400).json({ ok: false, error: 'Kunden-E-Mail fehlt (für Klarna erforderlich)' })
    }

    // Stripe erwartet Preise in Cent
    const lineItems = items.map(item => ({
      price_data: {
        currency:     'eur',
        unit_amount:  Math.round(parseFloat(item.price) * 100),
        product_data: {
          name:        item.name || 'Artikel',
          description: item.category || undefined
        }
      },
      quantity: 1
    }))

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['klarna'],   // nur Klarna
      line_items:           lineItems,
      mode:                 'payment',
      customer_email:       customer.email,

      // Klarna benötigt Lieferadresse
      shipping_address_collection: {
        allowed_countries: ['AT', 'DE', 'CH']
      },

      // Rückkehr-URLs
      success_url: `${req.headers.origin || 'http://localhost:3000'}/index.html?payment=success&method=klarna&orderId=${orderId}`,
      cancel_url:  `${req.headers.origin || 'http://localhost:3000'}/index.html?payment=cancelled&method=klarna`,

      metadata: {
        orderId:       orderId || '',
        paymentMethod: 'klarna',
        customerName:  customer?.name  || '',
        customerEmail: customer?.email || ''
      }
    })

    console.log(`✅ Klarna Session erstellt: ${session.id} für Bestellung ${orderId}`)
    res.json({ ok: true, url: session.url })

  } catch (err) {
    console.error('❌ /create-klarna-session Fehler:', err.message)

    // Hilfreiche Fehlermeldung falls Klarna im Stripe-Konto nicht aktiviert
    if (err.message && err.message.includes('klarna')) {
      return res.status(500).json({
        ok:    false,
        error: 'Klarna ist in deinem Stripe-Konto noch nicht aktiviert. ' +
               'Bitte unter dashboard.stripe.com → Einstellungen → Zahlungsmethoden → Klarna aktivieren.'
      })
    }

    res.status(500).json({ ok: false, error: err.message })
  }
})

// ============================================================
// ROUTE: Kontaktformular von Kunden weiterleiten
// ============================================================
app.post('/send-contact', async (req, res) => {
  try {
    const { from, fromEmail, subject, message, date } = req.body
    if (!from || !fromEmail || !message) {
      return res.status(400).json({ ok: false, error: 'Fehlende Felder' })
    }

    const info = await transporter.sendMail({
      from:    `"${from}" <no-reply@kauf-as.at>`,
      to:      'info@kauf-as.at',
      replyTo: fromEmail,
      subject: `[Kontaktformular] ${subject || 'Neue Nachricht'} – von ${from}`,
      text:
        `Neue Nachricht über das Kontaktformular:\n\n` +
        `Von:     ${from}\n` +
        `E-Mail:  ${fromEmail}\n` +
        `Betreff: ${subject}\n` +
        `Datum:   ${date}\n\n` +
        `Nachricht:\n${message}\n\n` +
        `---\nKauf & Pfand AS | kauf-as.at`
    })
    console.log(`✅ Kontaktformular von ${fromEmail} weitergeleitet:`, info.messageId)
    res.json({ ok: true })
  } catch (err) {
    console.error('❌ /send-contact Fehler:', err.message)
    res.status(500).json({ ok: false, error: err.message })
  }
})

// ============================================================
// ROUTE: Antwort an Kunden senden
// ============================================================
app.post('/send-reply', requireAdmin, async (req, res) => {
  try {
    const { to, toName, subject, replyText, originalMessage } = req.body
    if (!to || !replyText) {
      return res.status(400).json({ ok: false, error: 'Fehlende Felder' })
    }

    const info = await transporter.sendMail({
      from:    '"Kauf & Pfand AS" <info@kauf-as.at>',
      to:      `"${toName}" <${to}>`,
      subject: subject || 'Antwort von Kauf & Pfand AS',
      text:
        `Guten Tag ${toName},\n\n` +
        `${replyText}\n\n` +
        `---\nKauf & Pfand AS\n` +
        `Hetzendorferstraße 88/6A, 1120 Wien\n` +
        `E-Mail: info@kauf-as.at\n` +
        `Web: kauf-as.at\n\n` +
        `--- Ihre ursprüngliche Nachricht ---\n${originalMessage || ''}`
    })
    console.log(`✅ Antwort an ${to} gesendet:`, info.messageId)
    try {
      const preview = nodemailer.getTestMessageUrl(info)
      if (preview) console.log('   Vorschau:', preview)
    } catch(e) {}
    res.json({ ok: true })
  } catch (err) {
    console.error('❌ /send-reply Fehler:', err.message)
    res.status(500).json({ ok: false, error: err.message })
  }
})

// ============================================================
// STRIPE – SCHRITT 1: Checkout Session erstellen
// Der Browser ruft diese Route auf, wenn der Kunde
// "Mit Kreditkarte bezahlen" drückt.
// Stripe gibt eine session.url zurück → Kunde wird weitergeleitet.
// ============================================================
app.post('/create-checkout-session', async (req, res) => {
  try {
    if (stripeKey === STRIPE_KEY_PLACEHOLDER) {
      return res.status(500).json({ ok: false, error: 'Zahlungssystem ist noch nicht eingerichtet (kein Stripe-Key hinterlegt). Bitte den Shop-Betreiber kontaktieren.' })
    }
    const { orderId, items, customer, total } = req.body

    if (!items || !items.length) {
      return res.status(400).json({ ok: false, error: 'Keine Artikel übergeben' })
    }

    // Stripe erwartet Preise in Cent (Integer)
    const lineItems = items.map(item => ({
      price_data: {
        currency:     'eur',
        unit_amount:  Math.round(parseFloat(item.price) * 100),
        product_data: {
          name:        item.name || 'Artikel',
          description: item.category || undefined
        }
      },
      quantity: 1
    }))

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items:           lineItems,
      mode:                 'payment',
      customer_email:       customer?.email || undefined,

      // Nach erfolgreichem Payment → zurück zur Website
      success_url: `${req.headers.origin || 'http://localhost:3000'}/index.html?payment=success&orderId=${orderId}`,
      cancel_url:  `${req.headers.origin || 'http://localhost:3000'}/index.html?payment=cancelled`,

      metadata: {
        orderId:       orderId || '',
        customerName:  customer?.name || '',
        customerEmail: customer?.email || ''
      }
    })

    console.log(`✅ Stripe Session erstellt: ${session.id} für Bestellung ${orderId}`)
    res.json({ ok: true, url: session.url })

  } catch (err) {
    console.error('❌ /create-checkout-session Fehler:', err.message)
    res.status(500).json({ ok: false, error: err.message })
  }
})

// ============================================================
// STRIPE – SCHRITT 2: Webhook (Stripe ruft diese Route auf,
// sobald die Zahlung erfolgreich abgeschlossen wurde)
// Hier kannst du die Bestellung als "bezahlt" markieren und
// eine Bestätigungs-E-Mail senden.
//
// WICHTIG: Den Webhook-Secret in Stripe Dashboard eintragen
// (Abschnitt "Webhooks" → Endpoint-URL: http://DEINE-IP:3000/stripe-webhook)
// ============================================================
// Nach bestätigter Zahlung (Stripe-Webhook): Bestellung als bezahlt markieren, Artikel als verkauft markieren,
// Betrag mit der Bestellung vergleichen und den Inhaber benachrichtigen.
async function markOrderPaid(session, methodLabel) {
  const orderId = session.metadata && session.metadata.orderId
  if (!orderId || !collections.shopOrders) return
  const doc = await collections.shopOrders.findOne({ orderId })
  const paid = (session.amount_total || 0) / 100
  const mismatch = doc && Math.abs(Number(doc.total) - paid) > 0.01
  const upd = {
    status: 'new', paymentStatus: mismatch ? 'amount_mismatch' : 'paid', paidAt: new Date().toLocaleString('de-DE'),
    paymentMethod: methodLabel === 'Klarna' ? 'Klarna' : 'Kreditkarte (Stripe)', stripeSessionId: session.id
  }
  for (const c of ['shopOrders', 'orders']) await collections[c].updateOne({ orderId }, { $set: upd })
  if (doc && Array.isArray(doc.items) && !mismatch) {
    for (const it of doc.items) if (it && it.id) await collections.products.updateOne({ id: it.id, published: { $ne: false } }, { $set: { published: false, soldAt: new Date().toLocaleString('de-DE'), soldOrder: orderId } })
  }
  notifyAdmin(mismatch ? `⚠️ Zahlung weicht ab: ${orderId}` : `💳 Zahlung eingegangen: ${orderId} (${paid.toFixed(2)} €)`,
    `<h2>${mismatch ? 'Zahlungsbetrag weicht von der Bestellung ab!' : 'Zahlung eingegangen'}</h2><p>Bestellung <b>${esc(orderId)}</b> · bezahlt ${paid.toFixed(2)} € · Bestellsumme ${esc(doc && doc.total)} € · ${esc(upd.paymentMethod)}</p>`)
}
app.post('/stripe-webhook', (req, res) => {
  const sig           = req.headers['stripe-signature']
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET

  let event
  try {
    if (webhookSecret) {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret)
    } else {
      // Im Testbetrieb ohne Webhook-Secret – nur für lokale Entwicklung
      event = JSON.parse(req.body.toString())
      console.log('⚠️  Webhook ohne Signaturprüfung (kein STRIPE_WEBHOOK_SECRET gesetzt)')
    }
  } catch (err) {
    console.error('❌ Webhook Signatur-Fehler:', err.message)
    return res.status(400).send(`Webhook Error: ${err.message}`)
  }

  // Zahlung erfolgreich abgeschlossen (gilt für Kreditkarte UND Klarna)
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object
    const method  = session.metadata?.paymentMethod === 'klarna' ? 'Klarna' : 'Kreditkarte'
    console.log(`✅ ${method}-Zahlung erfolgreich! Session: ${session.id}`)
    console.log(`   Bestellung:    ${session.metadata?.orderId}`)
    console.log(`   Kunde:         ${session.metadata?.customerName}`)
    console.log(`   E-Mail:        ${session.customer_email}`)
    console.log(`   Betrag:        ${(session.amount_total / 100).toFixed(2)} €`)
    console.log(`   Zahlungsart:   ${method}`)

    markOrderPaid(session, method).catch(e => console.error('Bestellung konnte nicht als bezahlt markiert werden:', e.message))

    const logEntry = {
      event:         'payment_completed',
      method,
      orderId:       session.metadata?.orderId,
      sessionId:     session.id,
      amount:        (session.amount_total / 100).toFixed(2),
      currency:      session.currency,
      email:         session.customer_email,
      timestamp:     new Date().toISOString()
    }
    try {
      const logDir  = path.join(__dirname, 'logs')
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true })
      const logFile = path.join(logDir, 'payments.json')
      const existing = fs.existsSync(logFile)
        ? JSON.parse(fs.readFileSync(logFile, 'utf8'))
        : []
      existing.push(logEntry)
      fs.writeFileSync(logFile, JSON.stringify(existing, null, 2))
      console.log(`✅ ${method}-Zahlung in logs/payments.json gespeichert`)
    } catch (e) {
      console.error('Fehler beim Speichern des Logs:', e.message)
    }
  }

  // Zahlung fehlgeschlagen
  if (event.type === 'payment_intent.payment_failed') {
    const intent = event.data.object
    console.warn(`⚠️  Zahlung fehlgeschlagen: ${intent.id} – ${intent.last_payment_error?.message}`)
  }

  res.json({ received: true })
})

// ============================================================
// SERVER STARTEN
// ============================================================
const PORT = process.env.PORT || 3000
app.listen(PORT, async () => {
  await connectToDatabase()
  if (collections.settings) startBackupScheduler()
  console.log(ENC_KEY ? '🔐 IBAN-Verschlüsselung: AKTIV' : '⚠️  IBAN-Verschlüsselung: NICHT aktiv (Umgebungsvariable DATA_ENCRYPTION_KEY in Render setzen)')
  console.log(process.env.NOTIFY_EMAIL ? `📧 Benachrichtigungen an: ${process.env.NOTIFY_EMAIL}` : '📧 Benachrichtigungen gehen an die im Admin hinterlegte E-Mail-Adresse (oder SMTP_USER)')
  console.log('')
  console.log('╔══════════════════════════════════════════╗')
  console.log(`║  Kauf & Pfand AS Server läuft auf Port ${PORT}  ║`)
  console.log('╠══════════════════════════════════════════╣')
  console.log(`║  http://localhost:${PORT}                   ║`)
  console.log('╠══════════════════════════════════════════╣')
  console.log('║  Webhook-Secret:      ' +
    (process.env.STRIPE_WEBHOOK_SECRET ? '✅ JA  ' : '⚠️  NEIN') + '           ║')
  console.log('║  SMTP konfiguriert:   ' +
    (process.env.SMTP_USER ? '✅ JA  ' : '⚠️  Ethereal') + '          ║')
  console.log('║  Datenbank (Produkte):' +
    (collections.products ? '✅ Verbunden' : '❌ NICHT verbunden') + '     ║')
  console.log('╚══════════════════════════════════════════╝')
  checkStripeKeyConfigured()
})
