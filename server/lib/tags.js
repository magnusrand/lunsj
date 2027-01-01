/** Quick tags a visitor can put on a review. Keys are stored, labels are shown. */
const TAGS = {
  good_salad: "God salatbar",
  good_hot_food: "God varmmat",
  good_vegetarian: "Bra vegetar",
  varied_menu: "Variert meny",
  good_value: "Verdt prisen",
  friendly_staff: "Hyggelig betjening",
  long_queue: "Lang kø",
  little_variety: "Lite variasjon",
  expensive: "Dyrt",
  crowded: "Trangt",
};

/** [{ label, count }] with the most mentioned first. */
function countedTags(counts) {
  return Object.entries(counts || {})
    .filter(([key, count]) => TAGS[key] && count > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => ({ label: TAGS[key], count }));
}

module.exports = { TAGS, countedTags };
