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

const STRIPE_KEY_PLACEHOLDER = 'sk_test_HIER_DEINEN_STRIPE_SECRET_KEY_EINFUEGEN'
const stripeKey = process.env.STRIPE_SECRET_KEY || STRIPE_KEY_PLACEHOLDER
const stripe    = require('stripe')(stripeKey)

// ============================================================
// DATENBANK: MongoDB Atlas – zentrale Produktliste für den
// Online Shop, damit ALLE Besucher (egal welches Gerät) dieselben
// Kleinanzeigen sehen, statt jeder Browser seine eigene Version.
// ============================================================
const MONGODB_URI = process.env.MONGODB_URI || ''
let productsCollection = null

async function connectToDatabase() {
  if (!MONGODB_URI) {
    console.warn('⚠️  MONGODB_URI ist nicht gesetzt – Produkte werden NICHT zentral gespeichert!')
    return
  }
  try {
    const client = new MongoClient(MONGODB_URI)
    await client.connect()
    const db = client.db('kaufas')
    productsCollection = db.collection('products')
    await productsCollection.createIndex({ id: 1 }, { unique: true })
    console.log('✅ Mit MongoDB verbunden – Produkte werden zentral gespeichert.')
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
  if (!productsCollection) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const products = await productsCollection.find({}).sort({ createdAtTs: -1 }).toArray()
    res.json({ ok: true, products })
  } catch (err) {
    console.error('/api/products GET Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Neues Produkt anlegen (Admin: "Kleinanzeige erstellen")
app.post('/api/products', async (req, res) => {
  if (!productsCollection) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const product = req.body
    if (!product.id) return res.status(400).json({ ok: false, error: 'Produkt-ID fehlt' })
    await productsCollection.insertOne(product)
    res.json({ ok: true, product })
  } catch (err) {
    console.error('/api/products POST Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Produkt aktualisieren (Admin bearbeitet, oder automatische Deaktivierung nach Verkauf)
app.put('/api/products/:id', async (req, res) => {
  if (!productsCollection) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const updates = req.body
    delete updates._id  // MongoDB verwaltet _id selbst, nie von außen überschreiben
    const result = await productsCollection.updateOne({ id: req.params.id }, { $set: updates })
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
  if (!productsCollection) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const products = Array.isArray(req.body.products) ? req.body.products : []
    const cleaned = products.map(p => {
      const copy = { ...p }
      delete copy._id  // MongoDB vergibt eigene _id, nie von außen übernehmen
      return copy
    })
    await productsCollection.deleteMany({})
    if (cleaned.length > 0) await productsCollection.insertMany(cleaned)
    res.json({ ok: true, count: cleaned.length })
  } catch (err) {
    console.error('/api/products/sync Fehler:', err)
    res.status(500).json({ ok: false, error: String(err) })
  }
})

// Einzelnes Produkt löschen (Admin)
app.delete('/api/products/:id', async (req, res) => {
  if (!productsCollection) return res.status(503).json({ ok: false, error: 'Datenbank nicht verbunden' })
  try {
    const result = await productsCollection.deleteOne({ id: req.params.id })
    if (result.deletedCount === 0) return res.status(404).json({ ok: false, error: 'Produkt nicht gefunden' })
    res.json({ ok: true })
  } catch (err) {
    console.error('/api/products DELETE Fehler:', err)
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
    (productsCollection ? '✅ Verbunden' : '❌ NICHT verbunden') + '     ║')
  console.log('╚══════════════════════════════════════════╝')
  checkStripeKeyConfigured()
})
