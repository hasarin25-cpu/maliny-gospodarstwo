const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Przykładowa oferta startowa (w kolejnym kroku przeniesiemy do bazy danych)
let offer = {
  variety: 'Malina jesienna (Polana)',
  pricePerKg: 24,
  availableKg: 40,
  nextDelivery: 'Najbliższy piątek, 8:00–13:00',
  photoUrl: 'https://images.unsplash.com/photo-1577069861033-55d04cec4ef5?auto=format&fit=crop&w=900&q=80'
};

const orders = [];
let nextId = 1;

app.get('/api/offer', (req, res) => {
  res.json(offer);
});

app.get('/api/orders', (req, res) => {
  res.json(orders);
});

app.post('/api/orders', (req, res) => {
  const { customerName, phone, address, quantityKg, notes } = req.body;
  const qty = Number(quantityKg);

  if (!customerName || !phone || !address || !qty || qty <= 0) {
    return res.status(400).json({ error: 'Wypełnij poprawnie wymagane pola zamówienia.' });
  }

  if (qty > offer.availableKg) {
    return res.status(400).json({ error: `Dostępne jest tylko ${offer.availableKg} kg malin.` });
  }

  offer.availableKg = Number((offer.availableKg - qty).toFixed(2));

  const newOrder = {
    id: nextId++,
    customerName: String(customerName).trim(),
    phone: String(phone).trim(),
    address: String(address).trim(),
    quantityKg: qty,
    totalPrice: Number((qty * offer.pricePerKg).toFixed(2)),
    notes: notes ? String(notes).trim() : '',
    status: 'nowe',
    createdAt: new Date().toISOString()
  };

  orders.unshift(newOrder);
  console.log('Nowe zamówienie malin:', JSON.stringify(newOrder));

  res.status(201).json({ order: newOrder, availableKg: offer.availableKg });
});

app.patch('/api/orders/:id', (req, res) => {
  const orderId = Number(req.params.id);
  const { status } = req.body;
  const allowedStatuses = ['nowe', 'w_drodze', 'dostarczone'];

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ error: 'Nieprawidłowy status zamówienia.' });
  }

  const order = orders.find((o) => o.id === orderId);
  if (!order) {
    return res.status(404).json({ error: 'Nie znaleziono zamówienia.' });
  }

  order.status = status;
  console.log(`Zmieniono status zamówienia #${orderId} na ${status}`);
  res.json(order);
});

app.listen(PORT, () => {
  console.log(`Serwer działa na porcie ${PORT}`);
});
