const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const FARMER_PIN = process.env.FARMER_PIN || '1234';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let offer = {
  variety: 'Malina jesienna (Polana)',
  pricePerKg: 24,
  availableKg: 40,
  nextDelivery: 'Najbliższy piątek, 8:00–13:00',
  photoUrl: 'https://images.unsplash.com/photo-1577069861033-55d04cec4ef5?auto=format&fit=crop&w=900&q=80'
};

const orders = [];
let nextId = 1;

function checkFarmerPin(req, res, next) {
  const pin = req.header('x-farmer-pin');
  if (pin !== FARMER_PIN) {
    return res.status(401).json({ error: 'Brak autoryzacji panelu rolnika.' });
  }
  next();
}

async function sendOrderEmail(order) {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const toEmail = (process.env.FARMER_EMAIL || '').trim();
  const fromEmail = (process.env.FROM_EMAIL || 'onboarding@resend.dev').trim();
  const baseUrl = (process.env.APP_URL || '').trim().replace(/\/$/, '');

  if (!apiKey || !toEmail) {
    console.warn('EMAIL SKIPPED: brak RESEND_API_KEY lub FARMER_EMAIL w zmiennych środowiskowych.');
    return;
  }

  const confirmLink = baseUrl ? `${baseUrl}/confirm/${order.id}` : `/confirm/${order.id}`;

  const html = `
    <h2>Nowe zamówienie malin #${order.id} (oczekuje na akceptację)</h2>
    <p><strong>Klient:</strong> ${order.customerName}</p>
    <p><strong>Telefon:</strong> ${order.phone}</p>
    <p><strong>Adres dostawy:</strong> ${order.address}</p>
    <p><strong>Ilość:</strong> ${order.quantityKg} kg (${order.totalPrice} zł)</p>
    <p><strong>Uwagi:</strong> ${order.notes || 'brak'}</p>
    <p><a href="${confirmLink}">Kliknij tutaj, aby zaakceptować zamówienie</a></p>
  `;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [toEmail],
        subject: `Do akceptacji: zamówienie malin #${order.id} — ${order.customerName}`,
        html
      })
    });

    const bodyText = await resp.text();
    if (!resp.ok) {
      console.error(`RESEND ERROR (${resp.status}):`, bodyText);
    } else {
      console.log(`RESEND OK: wysłano zamówienie #${order.id} na ${toEmail}`, bodyText);
    }
  } catch (err) {
    console.error('RESEND EXCEPTION:', err.message);
  }
}

app.get('/api/offer', (req, res) => {
  res.json(offer);
});

// Zamówienia konkretnego klienta (podgląd statusu akceptacji)
app.get('/api/my-orders', (req, res) => {
  const name = String(req.query.customerName || '').trim().toLowerCase();
  if (!name) return res.json([]);
  const filtered = orders.filter((o) => o.customerName.toLowerCase() === name);
  res.json(filtered);
});

app.get('/api/orders', checkFarmerPin, (req, res) => {
  res.json(orders);
});

app.post('/api/orders', async (req, res) => {
  const { customerName, phone, address, quantityKg, notes } = req.body;
  const qty = Number(quantityKg);

  if (!customerName || !phone || !address || !qty || qty <= 0) {
    return res.status(400).json({ error: 'Wypełnij poprawnie wymagane pola zamówienia.' });
  }

  if (qty > offer.availableKg) {
    return res.status(400).json({ error: `Dostępne jest tylko ${offer.availableKg} kg malin.` });
  }

  // Nie odejmujemy jeszcze kilogramów — dopiero po akceptacji rolnika!
  const newOrder = {
    id: nextId++,
    customerName: String(customerName).trim(),
    phone: String(phone).trim(),
    address: String(address).trim(),
    quantityKg: qty,
    totalPrice: Number((qty * offer.pricePerKg).toFixed(2)),
    notes: notes ? String(notes).trim() : '',
    status: 'oczekuje_na_akceptacje',
    createdAt: new Date().toISOString()
  };

  orders.unshift(newOrder);
  console.log('Nowe zamówienie malin (oczekuje na akceptację):', JSON.stringify(newOrder));

  await sendOrderEmail(newOrder);

  res.status(201).json({ order: newOrder, availableKg: offer.availableKg });
});

function acceptOrder(order) {
  if (order.status === 'oczekuje_na_akceptacje') {
    if (order.quantityKg > offer.availableKg) {
      return { ok: false, error: `Za mało malin na stanie (zostało ${offer.availableKg} kg).` };
    }
    offer.availableKg = Number((offer.availableKg - order.quantityKg).toFixed(2));
  }
  order.status = 'potwierdzone';
  return { ok: true };
}

app.get('/confirm/:id', (req, res) => {
  const orderId = Number(req.params.id);
  const order = orders.find((o) => o.id === orderId);

  if (!order) {
    return res.status(404).send('<h1>Nie znaleziono zamówienia</h1>');
  }

  const result = acceptOrder(order);
  if (!result.ok) {
    return res.status(400).send(`<h1>Nie można zaakceptować</h1><p>${result.error}</p><p><a href="/">Wróć</a></p>`);
  }

  console.log(`Zaakceptowano zamówienie #${orderId}`);
  res.send(`
    <h1>Zamówienie #${order.id} zostało zaakceptowane</h1>
    <p>Klient: ${order.customerName} (${order.phone})</p>
    <p>Ilość: ${order.quantityKg} kg — ${order.totalPrice} zł</p>
    <p>Pozostało w zbiorze: ${offer.availableKg} kg</p>
    <p><a href="/">Wróć do aplikacji</a></p>
  `);
});

app.patch('/api/orders/:id', checkFarmerPin, (req, res) => {
  const orderId = Number(req.params.id);
  const { status } = req.body;
  const allowedStatuses = ['oczekuje_na_akceptacje', 'potwierdzone', 'odrzucone', 'w_drodze', 'dostarczone'];

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ error: 'Nieprawidłowy status zamówienia.' });
  }

  const order = orders.find((o) => o.id === orderId);
  if (!order) {
    return res.status(404).json({ error: 'Nie znaleziono zamówienia.' });
  }

  if (status === 'potwierdzone' && order.status === 'oczekuje_na_akceptacje') {
    const result = acceptOrder(order);
    if (!result.ok) {
      return res.status(400).json({ error: result.error });
    }
  } else {
    order.status = status;
  }

  console.log(`Zmieniono status zamówienia #${orderId} na ${order.status}`);
  res.json({ order, availableKg: offer.availableKg });
});

app.listen(PORT, () => {
  console.log(`Serwer działa na porcie ${PORT}`);
});
app.listen(PORT, () => {
  console.log(`Serwer działa na porcie ${PORT}`);
});
