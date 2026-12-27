// Requires the Firestore emulator; see "Tester" in README.md.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("Refusing to run without the Firestore emulator");
}
process.env.GCLOUD_PROJECT = "demo-lunsj";

// Never call the real address and company registries from tests
const realFetch = global.fetch;
global.fetch = (url, options) => {
  if (String(url).includes("geonorge.no")) return Promise.resolve(Response.json({ adresser: [] }));
  if (String(url).includes("brreg.no")) {
    return Promise.resolve(Response.json({
      navn: "Firma AS",
      organisasjonsnummer: "123456789",
      forretningsadresse: { adresse: ["Storgata 1"], postnummer: "0182", poststed: "OSLO" },
    }));
  }
  return realFetch(url, options);
};

const { app } = require("../index");
const db = require("firebase-admin").firestore();
const KEY = "storgata-1_0182_oslo";
let server;
let base;

const post = (path, fields, headers = {}) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(10000),
  });

const canteen = (key, extra = {}) =>
  db.collection("canteens").doc(key).set({
    addressKey: key, baseAddressKey: key, street: "Storgata 1", postalCode: "0182", city: "Oslo",
    companies: [{ name: "Firma AS", organisasjonsnummer: "123456789" }],
    averageRating: 0, totalReviews: 0, ratingDistribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, ...extra,
  });
const getCanteen = async (key = KEY) => (await db.collection("canteens").doc(key).get()).data();
const getReviews = async () => (await db.collection("canteens").doc(KEY).collection("reviews").get()).docs;

before(async () => {
  server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await db.terminate();
});
beforeEach(async () => {
  await db.recursiveDelete(db.collection("canteens"));
  await canteen(KEY);
});

test("pages render", async () => {
  await post("/api/anmeldelse", { addressKey: KEY, rating: "4", clientId: "a", comment: "Godt" });
  for (const path of ["/", "/kart", `/kantine/${KEY}`, "/api/siste-anmeldelser", "/api/manuell-kantine"]) {
    assert.equal((await fetch(base + path)).status, 200, path);
  }
  assert.equal((await fetch(`${base}/kantine/finnes-ikke`)).status, 404);
  assert.equal((await fetch(`${base}/kantine/${encodeURIComponent(`${KEY}/reviews/x`)}`)).status, 404);
  assert.equal((await fetch(`${base}/kantine/%E0%A4%A`)).status, 400);
});

test("non-string input gets a response", async () => {
  for (const path of ["sok-bedrift", "velg-bedrift", "anmeldelse", "endre-anmeldelse", "legg-til-kantine", "tilbakemelding"]) {
    const response = await fetch(`${base}/api/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: ["a"], orgnr: {}, addressKey: [], rating: [], message: {}, companyName: ["x"] }),
      signal: AbortSignal.timeout(3000),
    });
    assert.ok(response.status < 500, path);
  }
});

test("simultaneous submits store one review, and only its owner can edit it", async () => {
  const fields = { addressKey: KEY, rating: "5", clientId: "a", companyName: "Falsk AS", paymentType: "per_visit", price: "80" };
  await Promise.all([1, 2, 3].map(() => post("/api/anmeldelse", fields)));
  const reviews = await getReviews();
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].data().companyName, "");

  const edit = { ...fields, reviewId: reviews[0].id, rating: "1", price: "999999" };
  await post("/api/endre-anmeldelse", { ...edit, clientId: "b" });
  assert.equal((await getCanteen()).averageRating, 5);

  await post("/api/endre-anmeldelse", edit);
  const data = await getCanteen();
  assert.equal(data.averageRating, 1);
  assert.equal(data.totalReviews, 1);
  assert.deepEqual(data.info.pricePerVisit.values, []);
});

test("selected canteen must be at the submitted address", async () => {
  await canteen("annen_0001_oslo", { companies: [] });
  const manual = { companyName: "Ny AS", street: "Storgata 1", postalCode: "0182", city: "Oslo", canteenChoice: "existing" };
  const company = { orgnr: "123456789", canteenChoice: "existing" };
  for (const selectedCanteen of ["annen_0001_oslo", `${KEY}/reviews/falsk`]) {
    await post("/api/legg-til-kantine", { ...manual, selectedCanteen });
    await post("/api/velg-bedrift", { ...company, selectedCanteen });
  }
  assert.deepEqual((await getCanteen("annen_0001_oslo")).companies, []);
  assert.equal((await getReviews()).length, 0);

  const response = await post("/api/legg-til-kantine", { ...manual, selectedCanteen: KEY });
  assert.equal(response.status, 303);
  assert.equal((await getCanteen()).companies.length, 2);
  assert.equal((await post("/api/velg-bedrift", { ...company, selectedCanteen: KEY })).status, 303);
});

test("manual canteen keeps its name", async () => {
  await post("/api/legg-til-kantine", { companyName: "Ny AS", street: "Øvre gate 2", postalCode: "5003", city: "Bergen", canteenName: "2. etasje" });
  assert.equal((await getCanteen("øvre-gate-2_5003_bergen")).canteenName, "2. etasje");
});

test("top rated prefers rating and requires two reviews", async () => {
  const { getTopRatedCanteens } = require("../lib/firestore");
  await Promise.all([
    ...Array.from({ length: 55 }, (_, i) => canteen(`single-${i}`, { averageRating: 5, totalReviews: 1 })),
    canteen("best", { averageRating: 4.9, totalReviews: 40 }),
    canteen("ok", { averageRating: 3, totalReviews: 2 }),
  ]);
  assert.deepEqual((await getTopRatedCanteens(6)).map((c) => c.addressKey), ["best", "ok"]);
});

const sendFeedback = (forwardedFor) =>
  post("/api/tilbakemelding", { message: "" }, { "x-forwarded-for": forwardedFor });

test("rate limit follows the visitor, not the changing Google edge address", async () => {
  const remaining = async (forwardedFor) =>
    Number((await sendFeedback(forwardedFor)).headers.get("ratelimit-remaining"));
  const first = await remaining("1.1.1.1, 10.0.0.1");
  assert.equal(await remaining("1.1.1.1, 10.0.0.2"), first - 1);
  assert.equal(await remaining("2.2.2.2, 10.0.0.1"), first);
});

// Keep last: this uses up the shared write limit for the whole process
test("forged addresses cannot get past the shared write limit", async () => {
  const statuses = [];
  for (let i = 0; i < 301; i++) {
    statuses.push((await sendFeedback(`10.1.${i >> 8}.${i & 255}, 3.3.3.3`)).status);
  }
  assert.equal(statuses[0], 200);
  assert.equal(statuses.at(-1), 429);
});
