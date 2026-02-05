import express from "express";
import Stripe from "stripe";
import cors from "cors";
import admin from "firebase-admin";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const PRICE_ID = process.env.STRIPE_PRICE_ID;
const FRONTEND_URL = process.env.FRONTEND_URL;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)),
});
const db = admin.firestore();

const app = express();
app.use(cors({ origin: true }));

// JSON routes
app.use("/api", express.json());

async function requireAuth(req, res, next) {
  try {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: "No token" });
    const decoded = await admin.auth().verifyIdToken(token);
    req.uid = decoded.uid;
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

// Create/Update basic profile (display name)
app.post("/api/upsert-profile", requireAuth, async (req, res) => {
  const uid = req.uid;
  const { displayName } = req.body || {};
  await db.collection("users").doc(uid).set(
    {
      displayName: (displayName || "User").slice(0, 40),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  res.json({ ok: true });
});

// Create checkout session
app.post("/api/create-checkout-session", requireAuth, async (req, res) => {
  const uid = req.uid;

  const uref = db.collection("users").doc(uid);
  const usnap = await uref.get();
  const udata = usnap.data() || {};
  let customerId = udata.stripeCustomerId;

  if (!customerId) {
    const customer = await stripe.customers.create({ metadata: { uid } });
    customerId = customer.id;
    await uref.set({ stripeCustomerId: customerId }, { merge: true });
  }

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    line_items: [{ price: PRICE_ID, quantity: 1 }],
    client_reference_id: uid,
    success_url: `${FRONTEND_URL}/?paid=1`,
    cancel_url: `${FRONTEND_URL}/?canceled=1`,
  });

  res.json({ url: session.url });
});

// Customer Portal
app.post("/api/create-portal-session", requireAuth, async (req, res) => {
  const uid = req.uid;
  const snap = await db.collection("users").doc(uid).get();
  const data = snap.data() || {};
  if (!data.stripeCustomerId) return res.status(400).json({ error: "No customer" });

  const portal = await stripe.billingPortal.sessions.create({
    customer: data.stripeCustomerId,
    return_url: FRONTEND_URL,
  });

  res.json({ url: portal.url });
});

// Set premium color
app.post("/api/set-premium-style", requireAuth, async (req, res) => {
  const uid = req.uid;
  const { nameColor } = req.body;

  if (!/^#[0-9A-Fa-f]{6}$/.test(nameColor)) {
    return res.status(400).json({ error: "Color must be #RRGGBB" });
  }

  const ref = db.collection("users").doc(uid);
  const snap = await ref.get();
  const data = snap.data() || {};
  if (!data.premiumActive) return res.status(403).json({ error: "Not premium" });

  await ref.set({ premiumNameColor: nameColor }, { merge: true });
  res.json({ ok: true });
});

// Get my profile
app.get("/api/me", requireAuth, async (req, res) => {
  const uid = req.uid;
  const snap = await db.collection("users").doc(uid).get();
  res.json({ uid, ...(snap.data() || {}) });
});

// Stripe webhook (raw body)
app.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    const sig = req.headers["stripe-signature"];
    event = stripe.webhooks.constructEvent(req.body, sig, WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const uid = session.client_reference_id;

      await db.collection("users").doc(uid).set(
        {
          premiumActive: true,
          premiumBadgeText: "gafurov",
          stripeCustomerId: session.customer,
          stripeSubscriptionId: session.subscription,
          premiumUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
          perks: {
            ultraSearch: true,
            lists: true,
            profileCard: true,
            nightBoost: true,
            cosmeticFrames: true,
            vipTheme: true,
          },
        },
        { merge: true }
      );
    }

    if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      const sub = event.data.object;

      const q = await db.collection("users")
        .where("stripeSubscriptionId", "==", sub.id)
        .limit(1)
        .get();

      if (!q.empty) {
        const doc = q.docs[0];
        const active = sub.status === "active" || sub.status === "trialing";

        await doc.ref.set(
          {
            premiumActive: active,
            premiumUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    }

    res.json({ received: true });
  } catch (e) {
    res.status(500).send("Webhook handler failed");
  }
});

const port = process.env.PORT || 4242;
app.listen(port, () => console.log("Server running on", port));
