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
  if (String(url).includes("geonorge.no")) {
    const query = new URL(url).searchParams.get("sok").toLowerCase();
    const number = query.match(/^karl johans gate (5|9)b?(?=$|[ ,])/)?.[1];
    const adresser = number ? [{ adressenavn: "Karl Johans gate", nummer: Number(number), postnummer: "0154" }] : [];
    return Promise.resolve(Response.json({ adresser }));
  }
  if (String(url).includes("brreg.no") && String(url).includes("/enheter?")) {
    const company = (navn, ...adresse) => ({
      navn, organisasjonsnummer: "123456789", forretningsadresse: { adresse, postnummer: "0154", poststed: "OSLO" },
    });
    const enheter = new URL(url).searchParams.has("navn")
      ? [company("Navnetreff AS", "Annen gate 5")]
      : [
          company("Riktig AS", "Karl Johans gate 5"),
          company("Oppgang AS", "3. etasje", "Karl Johans gt. 5B"),
          company("Feil nummer AS", "Karl Johans gate 55"),
          company("Feil gate AS", "Johans gate 5"),
        ];
    return Promise.resolve(Response.json({ _embedded: { enheter } }));
  }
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
let testNumber = 0;

const post = (path, fields, headers = {}) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    // Each test is its own visitor, so tests do not use up each other's rate limit
    headers: { "x-forwarded-for": `10.0.0.${testNumber}, 10.1.1.1`, ...headers },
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
  testNumber += 1;
  await db.recursiveDelete(db.collection("canteens"));
  await canteen(KEY);
});

test("pages render", async () => {
  await post("/api/anmeldelse", { addressKey: KEY, rating: "4", clientId: "a", comment: "Godt" });
  for (const path of ["/", "/kart", `/kantine/${KEY}`, "/kantiner", "/kantiner?sorter=pris", "/kantiner?sorter=constructor", "/by/oslo", "/sitemap.xml", "/api/siste-anmeldelser", "/api/manuell-kantine"]) {
    assert.equal((await fetch(base + path)).status, 200, path);
  }
  assert.equal((await fetch(`${base}/kantine/finnes-ikke`)).status, 404);
  assert.equal((await fetch(`${base}/by/finnes-ikke`)).status, 404);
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
  const { getReviewedCanteens } = require("../lib/firestore");
  const { topRated } = require("../lib/canteens");
  await Promise.all([
    ...Array.from({ length: 55 }, (_, i) => canteen(`single-${i}`, { averageRating: 5, totalReviews: 1 })),
    canteen("best", { averageRating: 4.9, totalReviews: 40 }),
    canteen("ok", { averageRating: 3, totalReviews: 2 }),
  ]);
  assert.deepEqual(topRated(await getReviewedCanteens(), 6).map((c) => c.addressKey), ["best", "ok"]);
});

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days) => new Date(Date.now() - days * DAY);
const makeOlder = async (days) => (await getReviews())[0].ref.update({ createdAt: daysAgo(days) });
const totals = async () => {
  const { totalReviews, averageRating, ratingDistribution, info } = await getCanteen();
  return { totalReviews, averageRating, ratingDistribution, info };
};

test("a new review replaces the old one in the totals and keeps it as history", async () => {
  const old = { addressKey: KEY, clientId: "a", rating: "2", comment: "Kaldt", paymentType: "per_visit", price: "80" };
  const renewed = { addressKey: KEY, clientId: "a", rating: "5", comment: "Mye bedre", paymentType: "subscription", price: "900" };
  await post("/api/anmeldelse", { ...old, clientId: "b", rating: "3" });
  await post("/api/anmeldelse", renewed);
  const expected = await totals();
  await db.recursiveDelete(db.collection("canteens"));
  await canteen(KEY);

  await post("/api/anmeldelse", old);
  assert.match(await (await post("/api/anmeldelse", renewed)).text(), /nylig anmeldt/);
  await makeOlder(29);
  await post("/api/anmeldelse", renewed);
  assert.equal((await getCanteen()).averageRating, 2);

  await makeOlder(31);
  await Promise.all([post("/api/anmeldelse", renewed), post("/api/anmeldelse", renewed)]);
  await post("/api/anmeldelse", { ...old, clientId: "b", rating: "3" });
  assert.deepEqual(await totals(), expected);

  const mine = (await getReviews()).find((doc) => doc.data().clientId === "a").data();
  assert.equal(mine.previous.length, 1);
  assert.equal(mine.previous[0].comment, "Kaldt");
  assert.equal(mine.previous[0].clientId, undefined);

  const page = await (await fetch(`${base}/kantine/${KEY}`)).text();
  assert.match(page, /Vis 1 tidligere anmeldelse/);
  assert.match(page, /Kaldt/);
});

test("editing keeps the date and history", async () => {
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "a", rating: "2" });
  await makeOlder(40);
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "a", rating: "4" });
  const [before] = await getReviews();
  await post("/api/endre-anmeldelse", { addressKey: KEY, clientId: "a", reviewId: before.id, rating: "3", companyName: "Firma AS" });
  const after = (await getReviews())[0].data();
  assert.ok(after.createdAt.isEqual(before.data().createdAt));
  assert.equal(after.previous.length, 1);
  assert.equal(after.companyName, "Firma AS");
  assert.equal((await getCanteen()).averageRating, 3);
});

test("only the owner can delete, and totals follow", async () => {
  const empty = await totals();
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "a", rating: "2", comment: "Kaldt" });
  await makeOlder(40);
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "a", rating: "4", paymentType: "per_visit", price: "80", servingType: "buffet", employeeDiscount: "true" });
  const [doc] = await getReviews();
  const mine = { addressKey: KEY, clientId: "a", reviewId: doc.id };
  const previousId = doc.data().previous[0].id;

  await post("/api/slett-anmeldelse", { ...mine, clientId: "b" });
  await post("/api/slett-anmeldelse", { ...mine, clientId: "b", previousId });
  await post("/api/slett-anmeldelse", { ...mine, previousId: "" });
  await post("/api/slett-anmeldelse", { ...mine, previousId: "finnes-ikke" });
  assert.equal((await getReviews())[0].data().previous.length, 1);

  const before = await totals();
  await post("/api/slett-anmeldelse", { ...mine, previousId });
  assert.deepEqual((await getReviews())[0].data().previous, []);
  assert.deepEqual(await totals(), before);

  await post("/api/slett-anmeldelse", mine);
  assert.equal((await getReviews()).length, 0);
  const after = await totals();
  assert.equal(after.totalReviews, 0);
  assert.equal(after.averageRating, 0);
  assert.deepEqual(after.ratingDistribution, empty.ratingDistribution);
  assert.deepEqual(after.info.pricePerVisit.values, []);
  assert.equal(after.info.servingType.consensus, null);
  assert.equal((await fetch(`${base}/kantine/${KEY}`)).status, 200);
});

test("own review offers a new review only after 30 days, and never exposes clientId", async () => {
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "hemmelig-id", rating: "2" });
  const mine = async () => (await fetch(`${base}/api/min-anmeldelse/${KEY}?clientId=hemmelig-id`)).text();
  assert.match(await mine(), /Du kan skrive en ny anmeldelse fra/);
  await makeOlder(400);
  const html = await mine();
  assert.match(html, /Skriv ny anmeldelse/);
  assert.match(html, /Over ett år gammel/);
  assert.doesNotMatch(html, /hemmelig-id/);
  assert.doesNotMatch(await (await fetch(`${base}/kantine/${KEY}`)).text(), /hemmelig-id/);
});

test("review age is written in Norwegian", () => {
  const { timeAgo, isOverAYearOld } = require("../lib/dates");
  const now = new Date("2026-12-29T12:00:00Z");
  const ago = (days) => timeAgo(new Date(now - days * DAY), now);
  assert.deepEqual([0, 1, 5, 21, 90, 365, 800].map(ago), [
    "i dag", "i går", "for 5 dager siden", "for 3 uker siden", "for 2 måneder siden", "for 1 år siden", "for 2 år siden",
  ]);
  // 23:30 UTC is already the next day in Norway
  assert.equal(timeAgo(new Date("2026-12-28T23:30:00Z"), now), "i dag");
  assert.equal(isOverAYearOld(new Date(now - 366 * DAY), now), true);
});

const sendFeedback = (forwardedFor) =>
  post("/api/tilbakemelding", { message: "" }, { "x-forwarded-for": forwardedFor });

test("one perfect pair of reviews does not beat many very good ones", () => {
  const { topRated } = require("../lib/canteens");
  const list = [
    { addressKey: "few", averageRating: 5, totalReviews: 2 },
    { addressKey: "many", averageRating: 4.7, totalReviews: 20 },
    { addressKey: "poor", averageRating: 2, totalReviews: 20 },
  ];
  assert.deepEqual(topRated(list, 3).map((c) => c.addressKey), ["many", "few", "poor"]);
});

test("city pages join different spellings of the same city", async () => {
  await canteen("a", { city: "OSLO", street: "Agata 1", averageRating: 4, totalReviews: 1 });
  await canteen("b", { city: "Oslo", street: "Bgata 2", averageRating: 3, totalReviews: 1 });
  await canteen("c", { city: "KRISTIANSAND S", street: "Cgata 3", averageRating: 3, totalReviews: 1 });
  const page = await (await fetch(`${base}/by/oslo`)).text();
  assert.match(page, /Agata 1/);
  assert.match(page, /Bgata 2/);
  assert.doesNotMatch(page, /Cgata 3/);
  assert.match(await (await fetch(`${base}/by/kristiansand`)).text(), /Kantiner i Kristiansand/);
});

test("tags are counted, limited to known ones, and follow edits and deletion", async () => {
  const send = (path, tags, extra = {}) => {
    const body = new URLSearchParams({ addressKey: KEY, clientId: "a", rating: "4", ...extra });
    tags.forEach((tag) => body.append("tags", tag));
    return fetch(base + path, { method: "POST", redirect: "manual", body });
  };
  await send("/api/anmeldelse", ["good_salad", "long_queue", "hacked"]);
  assert.deepEqual((await getCanteen()).tags, { good_salad: 1, long_queue: 1 });
  assert.match(await (await fetch(`${base}/kantine/${KEY}`)).text(), /God salatbar/);

  const reviewId = (await getReviews())[0].id;
  await send("/api/endre-anmeldelse", ["good_salad"], { reviewId });
  assert.deepEqual((await getCanteen()).tags, { good_salad: 1 });
  await post("/api/slett-anmeldelse", { addressKey: KEY, clientId: "a", reviewId });
  assert.deepEqual((await getCanteen()).tags, {});
});

test("helpful counts each visitor once, never the author, and never exposes client IDs", async () => {
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "secret-author", rating: "4" });
  const reviewId = (await getReviews())[0].id;
  const vote = (clientId, helpful) => post("/api/nyttig", { addressKey: KEY, reviewId, clientId, helpful });
  await Promise.all([vote("secret-b", "true"), vote("secret-b", "true"), vote("secret-c", "true")]);
  assert.equal((await vote("secret-author", "true")).status, 404);
  assert.equal((await getReviews())[0].data().helpfulBy.length, 2);

  await post("/api/endre-anmeldelse", { addressKey: KEY, clientId: "secret-author", reviewId, rating: "3" });
  assert.equal((await getReviews())[0].data().helpfulBy.length, 2);
  assert.doesNotMatch(await (await fetch(`${base}/kantine/${KEY}`)).text(), /secret-/);

  await vote("secret-b", "false");
  assert.equal((await getReviews())[0].data().helpfulBy.length, 1);
});

test("front page lists only the visitor's own reviews", async () => {
  await canteen("annen", { street: "Annengata 2" });
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "mine-id", rating: "2", comment: "Min gamle" });
  await makeOlder(200);
  await post("/api/anmeldelse", { addressKey: "annen", clientId: "mine-id", rating: "5", comment: "Min nye" });
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "other-id", rating: "4", comment: "Andres" });

  const html = await (await post("/api/mine-anmeldelser", { clientId: "mine-id" })).text();
  // The outdated one comes first, as it needs attention
  assert.ok(html.indexOf("Min gamle") > 0 && html.indexOf("Min gamle") < html.indexOf("Min nye"));
  assert.doesNotMatch(html, /Andres|mine-id|other-id/);
  assert.equal(html.match(/is-outdated/g).length, 1);
  assert.equal((await post("/api/mine-anmeldelser", {})).status, 204);
});

test("reminds only when a review is missing or outdated", async () => {
  const ask = async (clientId, regularCanteen = KEY) =>
    (await post("/api/mine-anmeldelser", { clientId, regularCanteen })).text();
  assert.match(await ask("a"), /ikke anmeldt den faste kantinen din ennå/);
  assert.match(await ask("a", ""), /ikke anmeldt noen kantine ennå/);

  await post("/api/anmeldelse", { addressKey: KEY, clientId: "a", rating: "4" });
  assert.doesNotMatch(await ask("a"), /data-dismiss-prompt/);
  assert.doesNotMatch(await ask("a", ""), /data-dismiss-prompt/);
  await makeOlder(179);
  assert.doesNotMatch(await ask("a"), /data-dismiss-prompt/);
  await makeOlder(215);
  assert.match(await ask("a"), /Du anmeldte Storgata 1 for 7 måneder siden/);
  assert.match(await ask("a", ""), /Du anmeldte Storgata 1 for 7 måneder siden/);
  assert.match(await (await fetch(`${base}/api/min-anmeldelse/${KEY}?clientId=a`)).text(), /Fortsatt enig i anmeldelsen din/);
});

test("confirming an old review removes the reminder but keeps its date and the totals", async () => {
  await post("/api/anmeldelse", { addressKey: KEY, clientId: "a", rating: "4" });
  await makeOlder(215);
  const before = await totals();
  const review = (await getReviews())[0];
  const confirm = (clientId) =>
    post("/api/bekreft-anmeldelse", { addressKey: KEY, reviewId: review.id, clientId, onFrontPage: "true" });

  assert.equal((await confirm("b")).status, 404);
  assert.equal((await getReviews())[0].data().confirmedAt, undefined);

  const html = await (await confirm("a")).text();
  assert.doesNotMatch(html, /data-dismiss-prompt|is-outdated/);
  assert.match(html, /bekreftet i dag/);
  const data = (await getReviews())[0].data();
  assert.deepEqual(data.createdAt, review.data().createdAt);
  assert.deepEqual(await totals(), before);

  await post("/api/endre-anmeldelse", { addressKey: KEY, clientId: "a", reviewId: review.id, rating: "4" });
  assert.ok((await getReviews())[0].data().confirmedAt);
  await review.ref.update({ confirmedAt: daysAgo(200) });
  const again = await (await post("/api/mine-anmeldelser", { clientId: "a" })).text();
  assert.match(again, /bekreftet sist anmeldelsen av Storgata 1 for 6 måneder siden/);
  const hidden = await (await post("/api/mine-anmeldelser", { clientId: "a", hidePrompt: "true" })).text();
  assert.doesNotMatch(hidden, /data-dismiss-prompt/);
  assert.match(hidden, /is-outdated/);

  await post("/api/anmeldelse", { addressKey: KEY, clientId: "a", rating: "5" });
  const renewed = (await getReviews())[0].data();
  assert.equal(renewed.confirmedAt, undefined);
  assert.equal(renewed.previous[0].confirmedAt, undefined);
});

test("a new version starts with the facts, but not the opinions or price, of the last one", async () => {
  await canteen(KEY, { companies: [{ name: "Firma AS" }, { name: "Annet AS" }] });
  await post("/api/anmeldelse", {
    addressKey: KEY, clientId: "a", rating: "4", comment: "Gammel mening", tags: "good_salad", companyName: "Annet AS",
    paymentType: "per_visit", price: "85", servingType: "buffet", employeeDiscount: "false",
  });
  await makeOlder(215);
  const html = await (await fetch(`${base}/api/min-anmeldelse/${KEY}?clientId=a`)).text();
  const form = html.slice(html.indexOf('id="skriv-ny"'), html.indexOf("<summary>Rediger"));
  assert.match(form, /value="Annet AS" selected/);
  for (const value of ["per_visit", "buffet", "false"]) assert.match(form, new RegExp(`value="${value}" checked`));
  assert.equal(form.match(/ checked/g).length, 3);
  assert.match(form, /placeholder="Sist: 85"[^>]* value=""/);
  assert.doesNotMatch(form, /Gammel mening/);
});

test("search finds companies at an exact address, and by name otherwise", async () => {
  const search = async (query) => {
    const html = await (await post("/api/sok-bedrift", { query })).text();
    return [...html.matchAll(/company-name">([^<]*)</g)].map((m) => m[1]);
  };
  for (const query of ["Karl Johans gate 5", "karl johans gt. 5, oslo", "Karl Johans gate 5B"]) {
    assert.deepEqual(await search(query), ["Riktig AS", "Oppgang AS"], query);
  }
  for (const query of ["Karl Johan", "Studio 5", "7-Eleven"]) assert.deepEqual(await search(query), ["Navnetreff AS"], query);
  assert.deepEqual(await search("Karl Johans gate 9"), []);
  assert.match(await (await post("/api/sok-bedrift", { query: "Karl Johans gate 9" })).text(), /registrert på denne adressen/);
});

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
