const { toDate } = require("./dates");

/** Reviews an average canteen "starts with", so one 5-star review is not enough to win. */
const PRIOR_REVIEWS = 3;

/** "OSLO" and "Oslo" are both stored. Postal towns can also end in a letter, as in "KRISTIANSAND S". */
function cityName(city) {
  const words = String(city || "").trim().toLocaleLowerCase("nb").split(/\s+/);
  if (words.length > 1 && words[words.length - 1].length === 1) words.pop();
  return words
    .map((word) => (word === "i" || word === "på" ? word : word.charAt(0).toLocaleUpperCase("nb") + word.slice(1)))
    .join(" ");
}

function citySlug(city) {
  return cityName(city)
    .toLocaleLowerCase("nb")
    .replace(/æ/g, "ae")
    .replace(/ø/g, "o")
    .replace(/å/g, "a")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** "4,5" */
function formatRating(rating) {
  return Number(rating).toFixed(1).replace(".", ",");
}

/** Used for the colour of a score, in lists and on the map. */
function scoreLevel(rating) {
  if (!rating) return "none";
  if (rating >= 4) return "good";
  return rating >= 3 ? "ok" : "bad";
}

/** Best first. Canteens with few reviews are pulled towards the overall average. */
function byWeightedRating(canteens) {
  let sum = 0;
  let count = 0;
  for (const c of canteens) {
    sum += c.averageRating * c.totalReviews;
    count += c.totalReviews;
  }
  const overall = count > 0 ? sum / count : 0;
  const weighted = (c) =>
    (c.averageRating * c.totalReviews + overall * PRIOR_REVIEWS) / (c.totalReviews + PRIOR_REVIEWS);
  return [...canteens].sort((a, b) => weighted(b) - weighted(a) || b.totalReviews - a.totalReviews);
}

function topRated(canteens, limit) {
  return byWeightedRating(canteens).filter((c) => c.totalReviews >= 2).slice(0, limit);
}

function mostReviewed(canteens, limit) {
  return [...canteens].sort((a, b) => b.totalReviews - a.totalReviews).slice(0, limit);
}

function lunchPrice(canteen) {
  const price = canteen.info && canteen.info.pricePerVisit;
  return price && price.median != null ? price.median : null;
}

const SORTS = {
  vurdering: { label: "Best vurdert", sort: byWeightedRating },
  pris: {
    label: "Lavest pris per lunsj",
    sort: (canteens) =>
      [...canteens].sort((a, b) => (lunchPrice(a) ?? Infinity) - (lunchPrice(b) ?? Infinity) || 0),
  },
  nyeste: {
    label: "Sist lagt til",
    sort: (canteens) => {
      const added = (c) => (c.createdAt ? toDate(c.createdAt).getTime() : 0);
      return [...canteens].sort((a, b) => added(b) - added(a));
    },
  },
};

/** [{ name, slug, count }] with the most canteens first. */
function cities(canteens) {
  const bySlug = new Map();
  for (const c of canteens) {
    const slug = citySlug(c.city);
    if (!slug) continue;
    const city = bySlug.get(slug) || { name: cityName(c.city), slug, count: 0 };
    city.count += 1;
    bySlug.set(slug, city);
  }
  return [...bySlug.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "nb"));
}

module.exports = {
  cityName, citySlug, formatRating, scoreLevel, topRated, mostReviewed, lunchPrice, SORTS, cities,
};
