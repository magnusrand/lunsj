const { TAGS } = require("./tags");

/**
 * Request bodies and query strings can contain arrays or objects. Always go
 * through text() before using a value, so handlers only ever see strings.
 */
function text(value, maxLength = 200) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

/**
 * Return a safe Firestore document ID, or null.
 * A slash would address a document in a different collection.
 */
function documentId(value) {
  if (typeof value !== "string" || !value || value.length > 500) return null;
  if (value.includes("/") || value === "." || value === "..") return null;
  if (/^__.*__$/.test(value)) return null;
  return value;
}

function oneOf(value, allowed) {
  return allowed.includes(value) ? value : null;
}

/** Whole number within the range, or null. */
function integer(value, min, max) {
  const string = text(value, 20);
  if (!/^\d+$/.test(string)) return null;
  const number = Number(string);
  return number >= min && number <= max ? number : null;
}

/** Parse the fields shared by new and edited reviews. */
function parseReview(body) {
  const discount = oneOf(body.employeeDiscount, ["true", "false"]);
  return {
    rating: integer(body.rating, 1, 5),
    comment: text(body.comment, 500),
    // One checked box arrives as a string, several as an array
    tags: Object.keys(TAGS).filter((tag) => [].concat(body.tags).includes(tag)),
    companyName: text(body.companyName),
    paymentType: oneOf(body.paymentType, ["subscription", "per_visit"]),
    price: integer(body.price, 1, 9999),
    servingType: oneOf(body.servingType, ["buffet", "specific_dish", "by_weight"]),
    employeeDiscount: discount === null ? null : discount === "true",
  };
}

module.exports = { text, documentId, parseReview };
