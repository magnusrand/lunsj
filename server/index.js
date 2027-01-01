const path = require("path");
const express = require("express");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");

admin.initializeApp();

const { searchCompanies, searchCompaniesByAddress, getCompany } = require("./lib/brreg");
const { normalizeAddress } = require("./lib/address");
const { geocodeAddress } = require("./lib/kartverket");
const dates = require("./lib/dates");
const canteenLists = require("./lib/canteens");
const { TAGS, countedTags } = require("./lib/tags");
const { text, documentId, parseReview } = require("./lib/validation");
const {
  getCanteen,
  createOrUpdateCanteen,
  createManualCanteen,
  addReview,
  getReviews,
  getReviewByClientId,
  getReviewsByClientId,
  updateReview,
  confirmReview,
  deleteReview,
  deletePreviousReview,
  nextReviewDate,
  setHelpful,
  getReviewedCanteens,
  getRecentReviews,
  getCanteensAtAddress,
  getNextCanteenKey,
  addFeedback,
  backfillCoordinates,
} = require("./lib/firestore");

const SITE_URL = "https://god-lunsj.web.app";
const expressApp = express();

// Through Firebase Hosting, X-Forwarded-For is "visitor, Google edge", and the
// edge address changes between requests. Two hops makes req.ip the visitor.
// Requests sent straight to the function URL can forge the visitor address, so
// the shared limits below also cap total traffic per instance.
expressApp.set("trust proxy", 2);

/** Express 4 does not catch rejected promises, which would crash the process. */
function asyncRoute(handler) {
  return (req, res, next) => handler(req, res, next).catch(next);
}

expressApp.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        "script-src": ["'self'", "https://unpkg.com", "https://cloud.umami.is"],
        "style-src": ["'self'", "'unsafe-inline'", "https://unpkg.com", "https://fonts.googleapis.com"],
        "connect-src": ["'self'", "https://cloud.umami.is", "https://api-gateway.umami.dev", "https://tiles.openfreemap.org", "https://unpkg.com"],
        "font-src": ["'self'", "https://fonts.gstatic.com"],
        "img-src": ["'self'", "data:", "https://*.openfreemap.org"],
        "worker-src": ["blob:"],
      },
    },
  })
);

const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
});
const selectCompanyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
});
const searchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
});
/** Limit for all visitors combined, regardless of address. */
function sharedLimiter(max) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    keyGenerator: () => "all",
    standardHeaders: false,
    legacyHeaders: false,
  });
}
const sharedWriteLimiter = sharedLimiter(300);
const sharedSearchLimiter = sharedLimiter(3000);
expressApp.post("/api/sok-bedrift", searchLimiter, sharedSearchLimiter);
expressApp.post("/api/mine-anmeldelser", searchLimiter, sharedSearchLimiter);
expressApp.post("/api/anmeldelse", writeLimiter, sharedWriteLimiter);
expressApp.post("/api/endre-anmeldelse", writeLimiter, sharedWriteLimiter);
expressApp.post("/api/bekreft-anmeldelse", writeLimiter, sharedWriteLimiter);
expressApp.post("/api/slett-anmeldelse", writeLimiter, sharedWriteLimiter);
expressApp.post("/api/nyttig", writeLimiter, sharedWriteLimiter);
expressApp.post("/api/velg-bedrift", selectCompanyLimiter, sharedWriteLimiter);
expressApp.post("/api/legg-til-kantine", writeLimiter, sharedWriteLimiter);
expressApp.post("/api/tilbakemelding", writeLimiter, sharedWriteLimiter);

expressApp.set("view engine", "ejs");
Object.assign(expressApp.locals, dates, canteenLists, { TAGS, countedTags, SITE_URL });
// Browsers cache static files for an hour. A new address per deploy keeps an old
// script or stylesheet from being used with new HTML.
expressApp.locals.assetVersion = encodeURIComponent(
  (!process.env.FUNCTIONS_EMULATOR && process.env.K_REVISION) || Date.now()
);
expressApp.set("views", path.join(__dirname, "views"));
expressApp.use(express.urlencoded({ extended: true }));
expressApp.use(express.json());
expressApp.use((req, res, next) => {
  req.body = req.body || {};
  next();
});
expressApp.use("/api", (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

/**
 * Redirect to a canteen page.
 * For HTMX requests, uses HX-Redirect header.
 * Falls back to a 303 redirect for non-HTMX requests.
 */
function redirectToCanteen(req, res, addressKey, query) {
  let url = `/kantine/${encodeURIComponent(addressKey)}`;
  if (query) url += `?${query}`;
  if (req.headers["hx-request"]) {
    res.set("HX-Redirect", url);
    return res.send("");
  }
  return res.redirect(303, url);
}

/** The client may only pick a canteen that exists at the submitted address. */
async function isCanteenAtAddress(addressKey, baseAddressKey) {
  const canteens = await getCanteensAtAddress(baseAddressKey);
  return canteens.some((canteen) => canteen.addressKey === addressKey);
}

// Landing page
expressApp.get("/", asyncRoute(async (req, res) => {
  const canteens = await getReviewedCanteens().catch((err) => {
    console.error("Error loading landing page:", err);
    return [];
  });
  res.render("index", {
    popular: canteenLists.mostReviewed(canteens, 5),
    best: canteenLists.topRated(canteens, 5),
    cities: canteenLists.cities(canteens).slice(0, 8),
  });
}));

/** All canteens, or those in one city, in the order the visitor picked. */
async function renderCanteenList(req, res, slug) {
  const canteens = await getReviewedCanteens();
  const cities = canteenLists.cities(canteens);
  const city = slug ? cities.find((c) => c.slug === slug) : null;
  if (slug && !city) return res.status(404).render("404");

  const sortKey = Object.hasOwn(canteenLists.SORTS, text(req.query.sorter)) ? req.query.sorter : "vurdering";
  const shown = city ? canteens.filter((c) => canteenLists.citySlug(c.city) === slug) : canteens;
  res.render("canteen-list", {
    canteens: canteenLists.SORTS[sortKey].sort(shown),
    city,
    cities,
    sortKey,
    path: city ? `/by/${slug}` : "/kantiner",
  });
}

expressApp.get("/kantiner", asyncRoute((req, res) => renderCanteenList(req, res, null)));
expressApp.get("/by/:city", asyncRoute((req, res) => renderCanteenList(req, res, req.params.city)));

expressApp.get("/sitemap.xml", asyncRoute(async (req, res) => {
  const canteens = await getReviewedCanteens();
  const paths = [
    "/", "/kart", "/kantiner",
    ...canteenLists.cities(canteens).map((c) => `/by/${c.slug}`),
    ...canteens.map((c) => `/kantine/${encodeURIComponent(c.addressKey)}`),
  ];
  const urls = paths.map((p) => `<url><loc>${SITE_URL}${p.replace(/&/g, "&amp;").replace(/'/g, "&apos;")}</loc></url>`);
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>`
  );
}));

// Canteen page
expressApp.get("/kantine/:addressKey", asyncRoute(async (req, res) => {
  try {
    const addressKey = documentId(req.params.addressKey);
    const canteen = addressKey && (await getCanteen(addressKey));
    if (!canteen) {
      return res.status(404).render("404");
    }

    // Lazy geocoding backfill
    if (canteen.lat == null) {
      const coords = await geocodeAddress(canteen.street, canteen.postalCode, canteen.city);
      if (coords) {
        canteen.lat = coords.lat;
        canteen.lon = coords.lon;
        // Fire-and-forget Firestore backfill
        backfillCoordinates(req.params.addressKey, coords.lat, coords.lon).catch(() => {});
      }
    }

    const reviews = await getReviews(req.params.addressKey, 20);
    const needsMap = canteen.lat != null;
    const showLowScore = req.query.low_score === "1";
    res.render("canteen", { canteen, reviews, needsMap, showLowScore });
  } catch (err) {
    console.error("Error loading canteen:", err);
    res.status(500).render("error", { message: "Noe gikk galt." });
  }
}));

// Search companies via Brreg, by street address or by name
expressApp.post("/api/sok-bedrift", asyncRoute(async (req, res) => {
  const query = text(req.body.query, 100);
  if (query.length < 2) {
    return res.send("");
  }
  try {
    const atAddress = await searchCompaniesByAddress(query).catch((err) => {
      console.error("Address search error:", err);
      return null;
    });
    const companies = atAddress || (await searchCompanies(query));
    res.render("search-results", { companies, isAddress: Boolean(atAddress) });
  } catch (err) {
    console.error("Brreg search error:", err);
    res.send('<p class="error-text">Søket feilet. Prøv igjen.</p>');
  }
}));

// Select company -> create/find canteen -> redirect
// Two-step flow: first call checks for existing canteens, second call (with canteenChoice) creates/selects
expressApp.post("/api/velg-bedrift", asyncRoute(async (req, res) => {
  const orgnr = text(req.body.orgnr);
  const { canteenChoice, selectedCanteen } = req.body;
  if (!/^\d{9}$/.test(orgnr)) {
    return res.status(400).send("Mangler organisasjonsnummer.");
  }
  try {
    const company = await getCompany(orgnr);
    if (!company || !company.address) {
      return res.send(
        '<p class="error-text">Fant ikke adresse for denne bedriften.</p>'
      );
    }
    const baseAddressKey = normalizeAddress(
      company.address.street,
      company.address.postalCode,
      company.address.city
    );

    // Geocode the company address (fire once, reuse for all canteen writes)
    const coordinates = await geocodeAddress(
      company.address.street,
      company.address.postalCode,
      company.address.city
    );

    // Second call: user has made a choice
    if (canteenChoice === "existing" && selectedCanteen) {
      if (!(await isCanteenAtAddress(selectedCanteen, baseAddressKey))) {
        return res.send('<p class="error-text">Fant ikke kantinen. Prøv igjen.</p>');
      }
      await createOrUpdateCanteen(selectedCanteen, company, { baseAddressKey, coordinates });
      return redirectToCanteen(req, res, selectedCanteen);
    }
    if (canteenChoice === "new") {
      const newKey = await getNextCanteenKey(baseAddressKey);
      const trimmedName = text(req.body.canteenName, 100);
      await createOrUpdateCanteen(newKey, company, {
        baseAddressKey,
        canteenName: trimmedName || undefined,
        coordinates,
      });
      return redirectToCanteen(req, res, newKey);
    }

    // First call: check if canteens exist at this address
    const existingCanteens = await getCanteensAtAddress(baseAddressKey);

    // Check if this org already belongs to a kantine at this address
    const existingForOrg = existingCanteens.find(
      (c) => c.companies && c.companies.some((co) => co.organisasjonsnummer === orgnr)
    );
    if (existingForOrg) {
      // Returning org — update timestamp and redirect directly
      await createOrUpdateCanteen(existingForOrg.addressKey, company, { baseAddressKey, coordinates });
      return redirectToCanteen(req, res, existingForOrg.addressKey);
    }

    // First time for this org — show chooser (with or without existing canteens)
    res.render("partials/canteen-chooser", {
      canteens: existingCanteens,
      orgnr: company.organisasjonsnummer,
      companyName: company.name,
      street: company.address.street,
    });
  } catch (err) {
    console.error("Select company error:", err);
    res.send('<p class="error-text">Noe gikk galt. Prøv igjen.</p>');
  }
}));

// Submit a review, or a new version if the visitor already has an old one
expressApp.post("/api/anmeldelse", asyncRoute(async (req, res) => {
  const addressKey = documentId(req.body.addressKey);
  const clientId = text(req.body.clientId, 100);
  const review = parseReview(req.body);

  if (!addressKey || !review.rating) {
    return res.send(
      '<p class="error-text">Ugyldig anmeldelse. Velg en rating.</p>'
    );
  }
  if (!clientId) {
    return res.send(
      '<p class="error-text">Kunne ikke identifisere deg. Prøv å laste siden på nytt.</p>'
    );
  }

  try {
    const result = await addReview(addressKey, {
      ...review,
      clientId,
    });

    if (result.tooSoon) {
      return res.send(
        '<p class="notice-text">Du har nylig anmeldt denne kantinen. Last siden på nytt for å redigere anmeldelsen.</p>'
      );
    }

    return redirectToCanteen(req, res, addressKey, review.rating <= 2 ? "low_score=1" : undefined);
  } catch (err) {
    console.error("Review error:", err);
    res.send('<p class="error-text">Kunne ikke lagre anmeldelsen. Prøv igjen.</p>');
  }
}));

// The visitor's own review, with forms to renew, edit and delete it
expressApp.get("/api/min-anmeldelse/:addressKey", asyncRoute(async (req, res) => {
  const addressKey = documentId(req.params.addressKey);
  const clientId = text(req.query.clientId, 100);
  if (!addressKey || !clientId) return res.status(204).send("");

  try {
    const review = await getReviewByClientId(addressKey, clientId);
    if (!review) return res.status(204).send("");

    const canteen = await getCanteen(addressKey);
    if (!canteen) return res.status(204).send("");

    const nextDate = nextReviewDate(review);
    res.render("partials/my-review", {
      addressKey,
      companies: canteen.companies || [],
      review,
      nextDate,
      canRenew: nextDate <= new Date(),
    });
  } catch (err) {
    console.error("Get my review error:", err);
    res.status(204).send("");
  }
}));

/**
 * What to remind a visitor about, or null. Looks at their regular canteen, or
 * the one they reviewed last if they have not chosen a regular one.
 */
function reviewPrompt(items, regularKey) {
  const item = regularKey ? items.find((i) => i.canteen.addressKey === regularKey) : items[0];
  if (!item) return { addressKey: regularKey, review: null, street: null };
  if (!dates.isOutdated(item.review)) return null;
  return { addressKey: item.canteen.addressKey, review: item.review, street: item.canteen.street };
}

/** The visitor's own reviews, outdated ones first, and possibly a reminder in the banner. */
async function renderMyReviews(req, res, clientId) {
  const items = await getReviewsByClientId(clientId);
  const prompt = req.body.hidePrompt === "true" ? null : reviewPrompt(items, documentId(req.body.regularCanteen));
  const outdated = items.filter((item) => dates.isOutdated(item.review));
  const current = items.filter((item) => !dates.isOutdated(item.review));
  res.render("partials/my-reviews", { items: [...outdated, ...current], prompt });
}

// POST keeps the client ID out of URLs, and so out of request logs
expressApp.post("/api/mine-anmeldelser", asyncRoute(async (req, res) => {
  const clientId = text(req.body.clientId, 100);
  if (!clientId) return res.status(204).send("");
  try {
    await renderMyReviews(req, res, clientId);
  } catch (err) {
    console.error("My reviews error:", err);
    res.status(204).send("");
  }
}));

// The visitor still stands by an old review
expressApp.post("/api/bekreft-anmeldelse", asyncRoute(async (req, res) => {
  const addressKey = documentId(req.body.addressKey);
  const reviewId = documentId(req.body.reviewId);
  const clientId = text(req.body.clientId, 100);
  if (!addressKey || !reviewId || !clientId) return res.status(400).send("");

  const result = await confirmReview(addressKey, reviewId, clientId);
  if (result.notFound) return res.status(404).send("");
  if (req.body.onFrontPage === "true") return renderMyReviews(req, res, clientId);
  return redirectToCanteen(req, res, addressKey);
}));

// Update existing review
expressApp.post("/api/endre-anmeldelse", asyncRoute(async (req, res) => {
  const addressKey = documentId(req.body.addressKey);
  const reviewId = documentId(req.body.reviewId);
  const clientId = text(req.body.clientId, 100);
  const review = parseReview(req.body);

  if (!addressKey || !reviewId || !review.rating) {
    return res.send(
      '<p class="error-text">Ugyldig anmeldelse. Velg en rating.</p>'
    );
  }
  if (!clientId) {
    return res.send(
      '<p class="error-text">Kunne ikke identifisere deg. Prøv å laste siden på nytt.</p>'
    );
  }

  try {
    const result = await updateReview(addressKey, reviewId, clientId, review);
    if (result.notFound) {
      return res.send(
        '<p class="error-text">Kunne ikke finne anmeldelsen din.</p>'
      );
    }

    return redirectToCanteen(req, res, addressKey, review.rating <= 2 ? "low_score=1" : undefined);
  } catch (err) {
    console.error("Update review error:", err);
    res.send('<p class="error-text">Kunne ikke oppdatere anmeldelsen. Prøv igjen.</p>');
  }
}));

// Permanently delete own review, or only one earlier version of it
expressApp.post("/api/slett-anmeldelse", asyncRoute(async (req, res) => {
  const addressKey = documentId(req.body.addressKey);
  const reviewId = documentId(req.body.reviewId);
  const clientId = text(req.body.clientId, 100);
  const previousId = text(req.body.previousId, 100);
  // A malformed previousId must not fall through to deleting everything
  const deleteAll = req.body.previousId === undefined;

  if (!addressKey || !reviewId || !clientId || (!deleteAll && !previousId)) {
    return res.send('<p class="error-text">Kunne ikke finne anmeldelsen din.</p>');
  }

  try {
    const result = deleteAll
      ? await deleteReview(addressKey, reviewId, clientId)
      : await deletePreviousReview(addressKey, reviewId, clientId, previousId);
    if (result.notFound) {
      return res.send('<p class="error-text">Kunne ikke finne anmeldelsen din.</p>');
    }
    return redirectToCanteen(req, res, addressKey);
  } catch (err) {
    console.error("Delete review error:", err);
    res.send('<p class="error-text">Kunne ikke slette anmeldelsen. Prøv igjen.</p>');
  }
}));

// Mark or unmark a review as helpful
expressApp.post("/api/nyttig", asyncRoute(async (req, res) => {
  const addressKey = documentId(req.body.addressKey);
  const reviewId = documentId(req.body.reviewId);
  const clientId = text(req.body.clientId, 100);
  const helpful = req.body.helpful === "true";
  if (!addressKey || !reviewId || !clientId) return res.status(400).send("");

  const result = await setHelpful(addressKey, reviewId, clientId, helpful);
  if (result.notFound) return res.status(404).send("");
  res.render("partials/helpful-form", { addressKey, reviewId, count: result.count, marked: helpful });
}));

// Recent reviews (HTMX lazy load)
expressApp.get("/api/siste-anmeldelser", asyncRoute(async (req, res) => {
  try {
    const reviews = await getRecentReviews(3);
    res.render("partials/recent-reviews", { reviews });
  } catch (err) {
    console.error("Recent reviews error:", err);
    res.send("");
  }
}));

// Manual canteen form
expressApp.get("/api/manuell-kantine", (req, res) => {
  res.render("partials/manual-canteen-form");
});

// Manual canteen creation
expressApp.post("/api/legg-til-kantine", asyncRoute(async (req, res) => {
  const { canteenChoice, selectedCanteen } = req.body;

  const trimmedCompany = text(req.body.companyName);
  const trimmedStreet = text(req.body.street);
  const trimmedPostal = text(req.body.postalCode);
  const trimmedCity = text(req.body.city, 100);
  const trimmedCanteenName = text(req.body.canteenName, 100);

  if (!trimmedCompany || !trimmedStreet || !trimmedPostal || !trimmedCity) {
    return res.send('<p class="error-text">Alle feltene m&aring; fylles ut.</p>');
  }
  if (!/^[0-9]{4}$/.test(trimmedPostal)) {
    return res.send('<p class="error-text">Postnummer m&aring; v&aelig;re fire siffer.</p>');
  }

  try {
    const baseAddressKey = normalizeAddress(trimmedStreet, trimmedPostal, trimmedCity);
    const coordinates = await geocodeAddress(trimmedStreet, trimmedPostal, trimmedCity);

    // Second call: user picked an existing canteen
    if (canteenChoice === "existing" && selectedCanteen) {
      if (!(await isCanteenAtAddress(selectedCanteen, baseAddressKey))) {
        return res.send('<p class="error-text">Fant ikke kantinen. Prøv igjen.</p>');
      }
      await createManualCanteen(selectedCanteen, {
        street: trimmedStreet,
        postalCode: trimmedPostal,
        city: trimmedCity,
        companyName: trimmedCompany,
        baseAddressKey,
        coordinates,
      });
      return redirectToCanteen(req, res, selectedCanteen);
    }

    // Second call: user chose to create a new canteen
    if (canteenChoice === "new") {
      const newKey = await getNextCanteenKey(baseAddressKey);
      await createManualCanteen(newKey, {
        street: trimmedStreet,
        postalCode: trimmedPostal,
        city: trimmedCity,
        companyName: trimmedCompany,
        baseAddressKey,
        canteenName: trimmedCanteenName || undefined,
        coordinates,
      });
      return redirectToCanteen(req, res, newKey);
    }

    // First call: check for existing canteens at this address
    const existingCanteens = await getCanteensAtAddress(baseAddressKey);

    if (existingCanteens.length > 0) {
      // Show chooser with existing canteens
      return res.render("partials/canteen-chooser", {
        canteens: existingCanteens,
        companyName: trimmedCompany,
        street: trimmedStreet,
        canteenName: trimmedCanteenName,
        manualAddress: { street: trimmedStreet, postalCode: trimmedPostal, city: trimmedCity },
      });
    }

    // No existing canteens — create directly
    await createManualCanteen(baseAddressKey, {
      street: trimmedStreet,
      postalCode: trimmedPostal,
      city: trimmedCity,
      companyName: trimmedCompany,
      baseAddressKey,
      canteenName: trimmedCanteenName || undefined,
      coordinates,
    });
    return redirectToCanteen(req, res, baseAddressKey);
  } catch (err) {
    console.error("Manual canteen error:", err);
    res.send('<p class="error-text">Noe gikk galt. Pr&oslash;v igjen.</p>');
  }
}));

// Submit feedback
expressApp.post("/api/tilbakemelding", asyncRoute(async (req, res) => {
  const message = text(req.body.message, 1001);
  if (!message || message.length > 1000) {
    return res.send('<p class="error-text">Tilbakemeldingen er tom eller for lang.</p>');
  }
  try {
    await addFeedback(message);
    res.send('<p class="notice-text">Takk for tilbakemeldingen!</p>');
  } catch (err) {
    console.error("Feedback error:", err);
    res.send('<p class="error-text">Kunne ikke sende tilbakemeldingen. Prøv igjen.</p>');
  }
}));

// Map page
expressApp.get("/kart", asyncRoute(async (req, res) => {
  try {
    const canteens = (await getReviewedCanteens())
      .filter((c) => c.lat != null && c.lon != null)
      .map((c) => ({
        addressKey: c.addressKey,
        name: c.street,
        place: `${c.canteenName ? `${c.canteenName}, ` : ""}${canteenLists.cityName(c.city)}`,
        rating: c.averageRating,
        score: canteenLists.formatRating(c.averageRating),
        level: canteenLists.scoreLevel(c.averageRating),
        totalReviews: c.totalReviews,
        lat: c.lat,
        lon: c.lon,
      }));
    const focusKey = req.query.kantine || null;
    const focusCanteen = focusKey ? canteens.find((c) => c.addressKey === focusKey) : null;
    res.render("map", { canteens, focusCanteen, needsMap: true });
  } catch (err) {
    console.error("Error loading map:", err);
    res.status(500).render("error", { message: "Noe gikk galt." });
  }
}));

// 404 catch-all
expressApp.use((req, res) => {
  res.status(404).render("404");
});

// Express identifies error handlers by their four parameters
expressApp.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error("Unhandled request error:", err);
  res.status(status).render("error", { message: "Noe gikk galt." });
});

exports.app = onRequest({ region: "europe-west1", maxInstances: 10 }, expressApp);
