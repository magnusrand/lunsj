const DAY_MS = 24 * 60 * 60 * 1000;
/** After this, visitors are asked whether their review still holds. */
const REVIEW_OUTDATED_AFTER_DAYS = 180;
const TIME_ZONE = "Europe/Oslo";

const relative = new Intl.RelativeTimeFormat("nb", { numeric: "always" });
const longDate = new Intl.DateTimeFormat("nb-NO", { dateStyle: "long", timeZone: TIME_ZONE });
const isoDate = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE });

/** Accept a Firestore Timestamp or a Date. */
function toDate(value) {
  return typeof value.toDate === "function" ? value.toDate() : value;
}

/** Calendar days between two moments, as seen in Norway. */
function daysBetween(from, to) {
  return Math.round((Date.parse(isoDate.format(to)) - Date.parse(isoDate.format(from))) / DAY_MS);
}

/** "i dag", "for 3 uker siden", "for 2 år siden" */
function timeAgo(value, now = new Date()) {
  const days = Math.max(0, daysBetween(toDate(value), now));
  if (days === 0) return "i dag";
  if (days === 1) return "i går";
  if (days < 14) return `for ${days} dager siden`; // Intl says "døgn"
  if (days < 60) return relative.format(-Math.floor(days / 7), "week");
  if (days < 365) return relative.format(-Math.floor(days / 30.44), "month");
  return relative.format(-Math.max(1, Math.floor(days / 365.25)), "year");
}

function formatDate(value) {
  return longDate.format(toDate(value));
}

function isOverAYearOld(value, now = new Date()) {
  return daysBetween(toDate(value), now) > 365;
}

/** When the visitor last stood by a review: when written, or confirmed later. */
function validFrom(review) {
  return review.confirmedAt || review.createdAt;
}

function isOutdated(review, now = new Date()) {
  return daysBetween(toDate(validFrom(review)), now) >= REVIEW_OUTDATED_AFTER_DAYS;
}

module.exports = { DAY_MS, toDate, timeAgo, formatDate, isOverAYearOld, validFrom, isOutdated };
