const { randomUUID } = require("node:crypto");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { DAY_MS, toDate, validFrom } = require("./dates");

function db() {
  return getFirestore();
}

/**
 * Get the consensus value (most common) from a votes object.
 * Returns null if no votes.
 */
function getConsensus(votes) {
  if (!votes || Object.keys(votes).length === 0) return null;
  let best = null;
  let bestCount = 0;
  for (const [key, count] of Object.entries(votes)) {
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Get the median from an array of numbers.
 */
function getMedian(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Get a canteen by addressKey.
 */
async function getCanteen(addressKey) {
  const doc = await db().collection("canteens").doc(addressKey).get();
  if (!doc.exists) return null;
  return doc.data();
}

/**
 * Create or update a canteen document.
 * Adds the company to the companies array if not already present.
 * Supports baseAddressKey and canteenName for multi-canteen addresses.
 */
async function createOrUpdateCanteen(addressKey, company, { baseAddressKey, canteenName, coordinates } = {}) {
  const ref = db().collection("canteens").doc(addressKey);

  await db().runTransaction(async (tx) => {
    const doc = await tx.get(ref);

    if (!doc.exists) {
      const data = {
        addressKey,
        baseAddressKey: baseAddressKey || addressKey,
        street: company.address.street,
        postalCode: company.address.postalCode,
        city: company.address.city,
        municipality: company.address.municipality,
        municipalityNumber: company.address.municipalityNumber,
        companies: [
          {
            organisasjonsnummer: company.organisasjonsnummer,
            name: company.name,
            addedAt: new Date(),
          },
        ],
        averageRating: 0,
        totalReviews: 0,
        ratingDistribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (canteenName) data.canteenName = canteenName;
      if (coordinates) {
        data.lat = coordinates.lat;
        data.lon = coordinates.lon;
      }
      tx.set(ref, data);
    } else {
      const data = doc.data();
      const exists = data.companies.some(
        (c) => c.organisasjonsnummer === company.organisasjonsnummer
      );
      const updates = { updatedAt: FieldValue.serverTimestamp() };
      if (!data.baseAddressKey) {
        updates.baseAddressKey = baseAddressKey || addressKey;
      }
      if (coordinates && data.lat == null) {
        updates.lat = coordinates.lat;
        updates.lon = coordinates.lon;
      }
      if (!exists) {
        updates.companies = FieldValue.arrayUnion({
          organisasjonsnummer: company.organisasjonsnummer,
          name: company.name,
          addedAt: new Date(),
        });
      }
      if (Object.keys(updates).length > 1 || !exists) {
        tx.update(ref, updates);
      }
    }
  });
}

/**
 * Get all canteens at a given base address.
 * Also checks for legacy canteens that don't have baseAddressKey set
 * but whose addressKey matches the base.
 */
async function getCanteensAtAddress(baseAddressKey) {
  // Query by baseAddressKey field
  const snapshot = await db()
    .collection("canteens")
    .where("baseAddressKey", "==", baseAddressKey)
    .get();

  const canteens = snapshot.docs.map((doc) => doc.data());

  // Fallback: check if a legacy doc exists with addressKey = baseAddressKey but no baseAddressKey field
  if (canteens.length === 0) {
    const legacyDoc = await db().collection("canteens").doc(baseAddressKey).get();
    if (legacyDoc.exists) {
      canteens.push(legacyDoc.data());
    }
  }

  return canteens;
}

/**
 * Find the next available canteen key for a base address.
 * First canteen: baseAddressKey itself
 * Subsequent: baseAddressKey_2, _3, etc.
 */
async function getNextCanteenKey(baseAddressKey) {
  const existing = await getCanteensAtAddress(baseAddressKey);
  if (existing.length === 0) return baseAddressKey;

  // Find highest suffix
  let maxSuffix = 1;
  for (const c of existing) {
    const key = c.addressKey || "";
    if (key === baseAddressKey) continue;
    const match = key.match(/_(\d+)$/);
    if (match) {
      maxSuffix = Math.max(maxSuffix, parseInt(match[1], 10));
    }
  }
  return `${baseAddressKey}_${maxSuffix + 1}`;
}

/**
 * Create or update a canteen document from manual address entry (no org number).
 * Adds the company name to the companies array if not already present.
 */
async function createManualCanteen(addressKey, { street, postalCode, city, companyName, baseAddressKey, canteenName, coordinates }) {
  const ref = db().collection("canteens").doc(addressKey);

  await db().runTransaction(async (tx) => {
    const doc = await tx.get(ref);

    if (!doc.exists) {
      const data = {
        addressKey,
        baseAddressKey: baseAddressKey || addressKey,
        street,
        postalCode,
        city,
        companies: [
          {
            name: companyName,
            addedAt: new Date(),
          },
        ],
        averageRating: 0,
        totalReviews: 0,
        ratingDistribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (canteenName) data.canteenName = canteenName;
      if (coordinates) {
        data.lat = coordinates.lat;
        data.lon = coordinates.lon;
      }
      tx.set(ref, data);
    } else {
      const data = doc.data();
      const exists = data.companies.some((c) => c.name === companyName);
      const updates = { updatedAt: FieldValue.serverTimestamp() };
      if (!data.baseAddressKey) {
        updates.baseAddressKey = baseAddressKey || addressKey;
      }
      if (coordinates && data.lat == null) {
        updates.lat = coordinates.lat;
        updates.lon = coordinates.lon;
      }
      if (!exists) {
        updates.companies = FieldValue.arrayUnion({
          name: companyName,
          addedAt: new Date(),
        });
      }
      if (Object.keys(updates).length > 1 || !exists) {
        tx.update(ref, updates);
      }
    }
  });
}

/** Days before a visitor can write a new review instead of editing the last one. */
const NEW_REVIEW_AFTER_DAYS = 30;
const MAX_PREVIOUS_REVIEWS = 50;
const MAX_HELPFUL = 1000;

/** The date from which the owner of a review can write a new one. */
function nextReviewDate(review) {
  return new Date(toDate(review.createdAt).getTime() + NEW_REVIEW_AFTER_DAYS * DAY_MS);
}

function withVote(field, removed, added) {
  const votes = { ...((field && field.votes) || {}) };
  if (removed != null) votes[removed] = Math.max((votes[removed] || 0) - 1, 0);
  if (added != null) votes[added] = (votes[added] || 0) + 1;
  return { consensus: getConsensus(votes), votes };
}

/**
 * Calculate the canteen's totals when oldReview is replaced by newReview.
 * Pass null as oldReview when adding, and null as newReview when deleting.
 */
function replaceInTotals(canteen, oldReview, newReview) {
  const before = oldReview || {};
  const after = newReview || {};

  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, ...canteen.ratingDistribution };
  if (oldReview) distribution[before.rating] = Math.max(distribution[before.rating] - 1, 0);
  if (newReview) distribution[after.rating] += 1;

  let sum = 0;
  let count = 0;
  for (let i = 1; i <= 5; i++) {
    sum += i * distribution[i];
    count += distribution[i];
  }

  const info = { ...canteen.info };
  for (const field of ["paymentType", "servingType", "employeeDiscount"]) {
    if (before[field] == null && after[field] == null) continue;
    info[field] = withVote(info[field], before[field], after[field]);
  }

  const priceField = (review) =>
    review.price != null && review.paymentType
      ? review.paymentType === "subscription" ? "priceSubscription" : "pricePerVisit"
      : null;
  const setPrices = (field, change) => {
    const values = [...((info[field] && info[field].values) || [])];
    change(values);
    info[field] = { median: getMedian(values), values };
  };
  if (priceField(before)) {
    setPrices(priceField(before), (values) => {
      const index = values.indexOf(before.price);
      if (index !== -1) values.splice(index, 1);
    });
  }
  if (priceField(after)) setPrices(priceField(after), (values) => values.push(after.price));

  const tags = { ...canteen.tags };
  for (const tag of before.tags || []) tags[tag] = (tags[tag] || 0) - 1;
  for (const tag of after.tags || []) tags[tag] = (tags[tag] || 0) + 1;
  for (const tag of Object.keys(tags)) if (tags[tag] <= 0) delete tags[tag];

  return {
    totalReviews: Math.max((canteen.totalReviews || 0) + (newReview ? 1 : 0) - (oldReview ? 1 : 0), 0),
    averageRating: count > 0 ? Math.round((sum / count) * 10) / 10 : 0,
    ratingDistribution: distribution,
    info,
    tags,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/** The review fields a visitor fills in, without empty values. */
function reviewContent(review, canteen) {
  const knownCompany = (canteen.companies || []).some((c) => c.name === review.companyName);
  const content = {
    rating: review.rating,
    comment: review.comment,
    companyName: knownCompany ? review.companyName : "",
  };
  for (const field of ["paymentType", "price", "servingType", "employeeDiscount"]) {
    if (review[field] != null) content[field] = review[field];
  }
  if (review.tags.length > 0) content.tags = review.tags;
  return content;
}

/**
 * Add a review, or replace the visitor's earlier review with a new one.
 * Each visitor has one review document per canteen. Only its newest version
 * counts in the totals; earlier versions are kept in its `previous` list.
 * Returns { tooSoon: true } if the visitor's last review is too recent.
 */
async function addReview(addressKey, { clientId, ...review }) {
  const canteenRef = db().collection("canteens").doc(addressKey);
  const reviewsRef = canteenRef.collection("reviews");

  return db().runTransaction(async (tx) => {
    const canteenDoc = await tx.get(canteenRef);
    if (!canteenDoc.exists) throw new Error("Canteen not found");
    const existing = await tx.get(reviewsRef.where("clientId", "==", clientId).limit(1));
    const oldDoc = existing.empty ? null : existing.docs[0];
    const oldReview = oldDoc && oldDoc.data();
    if (oldReview && nextReviewDate(oldReview) > new Date()) return { tooSoon: true };

    const canteen = canteenDoc.data();
    const content = reviewContent(review, canteen);
    const data = { ...content, clientId, createdAt: FieldValue.serverTimestamp() };
    if (oldReview) {
      const { clientId: _, helpfulBy, confirmedAt, previous = [], updatedAt, ...oldVersion } = oldReview;
      data.previous = [{ ...oldVersion, id: randomUUID() }, ...previous].slice(0, MAX_PREVIOUS_REVIEWS);
    }

    tx.update(canteenRef, replaceInTotals(canteen, oldReview, content));
    tx.set(oldDoc ? oldDoc.ref : reviewsRef.doc(), data);
    return { tooSoon: false };
  });
}

/**
 * Get a single review by clientId.
 * Returns { id, ...data } or null.
 */
async function getReviewByClientId(addressKey, clientId) {
  const snapshot = await db()
    .collection("canteens")
    .doc(addressKey)
    .collection("reviews")
    .where("clientId", "==", clientId)
    .limit(1)
    .get();

  if (snapshot.empty) return null;
  const doc = snapshot.docs[0];
  return { id: doc.id, ...doc.data() };
}

/**
 * A visitor's reviews of all canteens, last written or confirmed first, as [{ review, canteen }].
 * Needs the collection group index on clientId in firestore.indexes.json.
 */
async function getReviewsByClientId(clientId) {
  const snapshot = await db().collectionGroup("reviews").where("clientId", "==", clientId).limit(100).get();
  if (snapshot.empty) return [];
  const canteens = await db().getAll(...snapshot.docs.map((doc) => doc.ref.parent.parent));
  return snapshot.docs
    .map((doc, i) => ({ review: { id: doc.id, ...doc.data() }, canteen: canteens[i].data() }))
    .filter((item) => item.canteen && item.review.createdAt)
    .sort((a, b) => toDate(validFrom(b.review)) - toDate(validFrom(a.review)));
}

/**
 * Run a change on a review in a transaction, if it belongs to clientId.
 * Returns { notFound: true } otherwise.
 */
async function changeOwnReview(addressKey, reviewId, clientId, change) {
  const canteenRef = db().collection("canteens").doc(addressKey);
  const reviewRef = canteenRef.collection("reviews").doc(reviewId);

  return db().runTransaction(async (tx) => {
    const canteenDoc = await tx.get(canteenRef);
    const reviewDoc = await tx.get(reviewRef);
    if (!canteenDoc.exists || !reviewDoc.exists || reviewDoc.data().clientId !== clientId) {
      return { notFound: true };
    }
    change({ tx, canteenRef, reviewRef, canteen: canteenDoc.data(), review: reviewDoc.data() });
    return { notFound: false };
  });
}

/** Correct the newest version of a review. Keeps its date and earlier versions. */
function updateReview(addressKey, reviewId, clientId, newReview) {
  return changeOwnReview(addressKey, reviewId, clientId, ({ tx, canteenRef, reviewRef, canteen, review }) => {
    const content = reviewContent(newReview, canteen);
    const data = { ...content, clientId, createdAt: review.createdAt, updatedAt: FieldValue.serverTimestamp() };
    if (review.previous) data.previous = review.previous;
    if (review.helpfulBy) data.helpfulBy = review.helpfulBy;
    if (review.confirmedAt) data.confirmedAt = review.confirmedAt;
    tx.update(canteenRef, replaceInTotals(canteen, review, content));
    tx.set(reviewRef, data);
  });
}

/** Record that the visitor still stands by a review. Its date and the totals stay the same. */
function confirmReview(addressKey, reviewId, clientId) {
  return changeOwnReview(addressKey, reviewId, clientId, ({ tx, reviewRef }) => {
    tx.update(reviewRef, { confirmedAt: FieldValue.serverTimestamp() });
  });
}

/** Permanently delete a visitor's review of a canteen, including earlier versions. */
function deleteReview(addressKey, reviewId, clientId) {
  return changeOwnReview(addressKey, reviewId, clientId, ({ tx, canteenRef, reviewRef, canteen, review }) => {
    tx.update(canteenRef, replaceInTotals(canteen, review, null));
    tx.delete(reviewRef);
  });
}

/** Permanently delete one earlier version. Totals only count the newest, so they stay the same. */
function deletePreviousReview(addressKey, reviewId, clientId, previousId) {
  return changeOwnReview(addressKey, reviewId, clientId, ({ tx, reviewRef, review }) => {
    tx.update(reviewRef, { previous: (review.previous || []).filter((p) => p.id !== previousId) });
  });
}

/**
 * Mark or unmark someone else's review as helpful. Repeating a call changes nothing.
 * Returns { notFound: true } for a missing review or the visitor's own.
 */
async function setHelpful(addressKey, reviewId, clientId, helpful) {
  const ref = db().collection("canteens").doc(addressKey).collection("reviews").doc(reviewId);

  return db().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists || doc.data().clientId === clientId) return { notFound: true };
    const others = (doc.data().helpfulBy || []).filter((id) => id !== clientId);
    const helpfulBy = helpful ? [...others, clientId].slice(-MAX_HELPFUL) : others;
    tx.update(ref, { helpfulBy });
    return { notFound: false, count: helpfulBy.length };
  });
}

/**
 * Get reviews for a canteen, ordered by newest first.
 * Leaves out the client IDs, which must never reach a page.
 */
async function getReviews(addressKey, limit = 20) {
  const snapshot = await db()
    .collection("canteens")
    .doc(addressKey)
    .collection("reviews")
    .orderBy("createdAt", "desc")
    .limit(limit)
    .get();

  return snapshot.docs.map((doc) => {
    const { clientId, helpfulBy = [], ...review } = doc.data();
    return { ...review, id: doc.id, helpfulCount: helpfulBy.length };
  });
}

/** All canteens with at least one review. Lists, city pages and the map are built from these. */
async function getReviewedCanteens() {
  const snapshot = await db().collection("canteens").where("totalReviews", ">", 0).get();
  return snapshot.docs.map((doc) => doc.data());
}

/**
 * Get recent reviews across all canteens (collection group query).
 */
async function getRecentReviews(limit = 8) {
  const snapshot = await db()
    .collectionGroup("reviews")
    .orderBy("createdAt", "desc")
    .limit(limit)
    .get();

  const reviews = [];
  for (const doc of snapshot.docs) {
    const review = doc.data();
    // Get parent canteen info for display
    const canteenRef = doc.ref.parent.parent;
    if (canteenRef) {
      const canteenDoc = await canteenRef.get();
      if (canteenDoc.exists) {
        const canteen = canteenDoc.data();
        review.addressKey = canteen.addressKey;
        review.street = canteen.street;
        review.city = canteen.city;
      }
    }
    reviews.push(review);
  }

  return reviews;
}

/**
 * Backfill coordinates on an existing canteen doc.
 */
async function backfillCoordinates(addressKey, lat, lon) {
  await db().collection("canteens").doc(addressKey).update({ lat, lon });
}

/**
 * Add general feedback to the feedback collection.
 */
async function addFeedback(message) {
  await db().collection("feedback").add({
    message,
    createdAt: FieldValue.serverTimestamp(),
  });
}

module.exports = {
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
};
