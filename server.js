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
const DATA_COLLECTIONS = ['products', 'orders', 'shopOrders', 'requests', 'appointments', 'settings']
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
    console.log('✅ Mit MongoDB verbunden – Produkte, Bestellungen, Anfragen & Termine werden zentral gespeichert.')
  } catch (err) {
    console.error('❌ MongoDB-Verbindung fehlgeschlagen:', err.message)
  }
}

const app = express()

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

// Statische Dateien ausliefern (index.html, app.js, styles.css)
app.use(express.static(path.join(__dirname)))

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
app.post('/api/products', async (req, res) => {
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
app.put('/api/products/:id', async (req, res) => {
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
app.post('/api/products/sync', async (req, res) => {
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
    res.json({ ok: true, count: cleaned.length })
  } catch (err) {
    console.error('/api/products/sync Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Einzelnes Produkt löschen (Admin)
app.delete('/api/products/:id', async (req, res) => {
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
app.get('/api/data/:collection', async (req, res) => {
  const col = getCollectionOr404(req, res)
  if (!col) return
  try {
    const items = await col.find({}).toArray()
    res.json({ ok: true, items })
  } catch (err) {
    console.error(`/api/data/${req.params.collection} GET Fehler:`, err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Kompletten Bestand eines Datentyps synchronisieren (ersetzt alles
// durch den aktuellen Stand aus dem Browser - wird automatisch
// aufgerufen, sobald sich im Admin-Bereich etwas ändert)
app.post('/api/data/:collection/sync', async (req, res) => {
  const col = getCollectionOr404(req, res)
  if (!col) return
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : []
    const cleaned = items.map(item => {
      const copy = { ...item }
      delete copy._id
      return copy
    })

    // Gleiche Sicherheitssperre wie bei Produkten: nie den kompletten
    // Bestand löschen, wenn eine leere oder stark unvollständige Liste
    // ankommt, aber echte Daten vorhanden sind.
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
app.post('/api/data/:collection/append', async (req, res) => {
  const col = getCollectionOr404(req, res)
  if (!col) return
  try {
    const item = { ...req.body.item }
    delete item._id
    await col.insertOne(item)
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

app.post('/api/prices', async (req, res) => {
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
      twoFactorCode: '', email: '', phone: ''
    }
    await collections.settings.insertOne(initial)
    return initial
  }
  return doc
}

app.post('/api/admin/login', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const { username, password } = req.body
    const cred = await getAdminCredentials()
    if (!cred || username !== cred.username || !verifyPassword(password, cred.passwordSalt, cred.passwordHash)) {
      return res.json({ ok: false, error: 'Benutzername oder Passwort falsch.' })
    }
    res.json({ ok: true, needs2FA: !!cred.twoFactorCode })
  } catch (err) {
    console.error('/api/admin/login Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

app.post('/api/admin/verify-2fa', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const { code } = req.body
    const cred = await getAdminCredentials()
    if (!cred || !cred.twoFactorCode || code !== cred.twoFactorCode) {
      return res.json({ ok: false, error: 'Sicherheitscode falsch.' })
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/admin/verify-2fa Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Zugangsdaten ändern - verlangt IMMER das aktuelle Passwort, damit nicht
// irgendjemand mit Zugriff auf die Adresse einfach die Zugangsdaten überschreiben kann.
app.post('/api/admin/change-credentials', async (req, res) => {
  if (!collections.settings) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const { currentPassword, newUsername, newPassword, new2fa, email, phone, removeTwoFactor } = req.body
    const cred = await getAdminCredentials()
    if (!cred || !verifyPassword(currentPassword, cred.passwordSalt, cred.passwordHash)) {
      return res.json({ ok: false, error: 'Aktuelles Passwort ist falsch.' })
    }
    const updates = {}
    if (newUsername) updates.username = newUsername
    if (newPassword) {
      const { hash, salt } = hashPassword(newPassword)
      updates.passwordHash = hash
      updates.passwordSalt = salt
    }
    if (new2fa) updates.twoFactorCode = new2fa
    if (removeTwoFactor) updates.twoFactorCode = ''
    if (email) updates.email = email
    if (phone) updates.phone = phone
    await collections.settings.updateOne({ _key: 'adminCredentials' }, { $set: updates })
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
    const { email, code, phone, newUsername, newPassword } = req.body
    const cred = await getAdminCredentials()
    if (!cred || !cred.email || !cred.twoFactorCode) {
      return res.json({ ok: false, error: 'Konto-Wiederherstellung ist nicht eingerichtet.' })
    }
    if ((email || '').trim().toLowerCase() !== cred.email.trim().toLowerCase()) {
      return res.json({ ok: false, error: 'E-Mail-Adresse stimmt nicht überein.' })
    }
    if ((code || '').trim() !== cred.twoFactorCode) {
      return res.json({ ok: false, error: 'Sicherheitscode ist nicht korrekt.' })
    }
    if (cred.phone) {
      const normalize = s => (s || '').replace(/[\s\-()]/g, '')
      if (normalize(phone) !== normalize(cred.phone)) {
        return res.json({ ok: false, error: 'Telefonnummer stimmt nicht überein.' })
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
    await collections.settings.updateOne({ _key: 'adminCredentials' }, { $set: updates })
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
    res.json({
      ok: true,
      username: cred.username,
      hasEmail: !!cred.email,
      hasPhone: !!cred.phone,
      has2FA: !!cred.twoFactorCode
    })
  } catch (err) {
    console.error('/api/admin/status Fehler:', err)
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
app.post('/send-shipping-notification', async (req, res) => {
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
app.post('/send-reply', async (req, res) => {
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
