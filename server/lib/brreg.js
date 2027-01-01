const { findAddresses } = require("./kartverket");

const BRREG_BASE = "https://data.brreg.no/enhetsregisteret/api";
const FETCH_TIMEOUT_MS = 5000;

// Simple in-memory cache (5 min TTL)
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

function getCached(key) {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.time < CACHE_TTL) {
    return entry.data;
  }
  cache.delete(key);
  return null;
}

function setCache(key, data) {
  cache.set(key, { data, time: Date.now() });
  // Evict old entries if cache grows too large
  if (cache.size > 200) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
}

function isRelevant(company) {
  return (company.forretningsadresse || company.beliggenhetsadresse) && !/ holding/i.test(company.navn);
}

function toSearchResult(company) {
  const address = company.forretningsadresse || company.beliggenhetsadresse;
  const place = `${address.postnummer || ""} ${address.poststed || ""}`;
  return {
    organisasjonsnummer: company.organisasjonsnummer,
    navn: company.navn,
    address: [(address.adresse || []).join(", "), place].filter(Boolean).join(", ").trim(),
  };
}

/** "Karl Johans gt. 5" and "Drammensvn 5" are common short forms. */
function spellOutStreet(value) {
  return value
    .toLowerCase()
    .replace(/(^|\s)gt\.?(?=\s)/g, "$1gate")
    .replace(/(\p{L})gt\.?(?=\s)/gu, "$1gata")
    .replace(/(\p{L})vn\.?(?=\s)/gu, "$1veien");
}

/** Street and house number at the start of a text, or null. A letter after the number is ignored. */
function parseStreet(value) {
  const match = spellOutStreet(value.trim()).match(/^(\p{L}.*?)\s+(\d+)\s?\p{L}?(?=$|[\s,])/u);
  return match && { street: match[1], number: match[2] };
}

/**
 * Companies with their main office at an address, largest first.
 * Returns null if the query is not a real street address.
 * Brreg matches any word of an address, so Kartverket finds the postal codes
 * first, and the street and number are compared here.
 */
async function searchCompaniesByAddress(query) {
  const wanted = parseStreet(query);
  if (!wanted) return null;
  const cacheKey = `address:${query.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const isWanted = (a) => a && a.number === wanted.number && a.street.toLowerCase() === wanted.street;
  const addresses = (await findAddresses(spellOutStreet(query))).filter(isWanted);
  if (addresses.length === 0) return null;

  const longestWord = wanted.street.split(/\s+/).sort((a, b) => b.length - a.length)[0];
  const params = new URLSearchParams({
    "forretningsadresse.adresse": longestWord,
    "forretningsadresse.postnummer": [...new Set(addresses.map((a) => a.postalCode))].join(","),
    fraAntallAnsatte: "5",
    sort: "antallAnsatte,desc",
    size: "300",
  });
  const res = await fetch(`${BRREG_BASE}/enheter?${params}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Brreg API returned ${res.status}`);
  const data = await res.json();

  const results = ((data._embedded && data._embedded.enheter) || [])
    .filter(isRelevant)
    .filter((company) => (company.forretningsadresse?.adresse || []).some((line) => isWanted(parseStreet(line))))
    .slice(0, 15)
    .map(toSearchResult);
  setCache(cacheKey, results);
  return results;
}

/**
 * Search for companies by name.
 * Returns simplified list with name, orgnr, and address string.
 */
async function searchCompanies(query) {
  const cacheKey = `search:${query.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `${BRREG_BASE}/enheter?navn=${encodeURIComponent(query)}&fraAntallAnsatte=5&size=8`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") return [];
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    throw new Error(`Brreg API returned ${res.status}`);
  }

  const data = await res.json();
  const enheter = (data._embedded && data._embedded.enheter) || [];

  const results = enheter.filter(isRelevant).map(toSearchResult);

  setCache(cacheKey, results);
  return results;
}

/**
 * Get full company details by organization number.
 * Returns structured address data for canteen creation.
 */
async function getCompany(orgnr) {
  const cacheKey = `company:${orgnr}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `${BRREG_BASE}/enheter/${encodeURIComponent(orgnr)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") return null;
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Brreg API returned ${res.status}`);
  }

  const e = await res.json();
  const addr = e.forretningsadresse || e.beliggenhetsadresse;

  if (!addr) {
    return { name: e.navn, organisasjonsnummer: e.organisasjonsnummer, address: null };
  }

  const streetParts = addr.adresse || [];
  // Take first line, skip c/o lines
  let street = streetParts.find((s) => !/^c\/o\s/i.test(s)) || streetParts[0] || "";

  const result = {
    name: e.navn,
    organisasjonsnummer: e.organisasjonsnummer,
    address: {
      street,
      postalCode: addr.postnummer || "",
      city: addr.poststed || "",
      municipality: addr.kommune || "",
      municipalityNumber: addr.kommunenummer || "",
    },
  };

  setCache(cacheKey, result);
  return result;
}

module.exports = { searchCompanies, searchCompaniesByAddress, getCompany };
