// Generate or retrieve client ID for duplicate review prevention
(function () {
  let clientId = localStorage.getItem("lunsj_client_id");
  if (!clientId) {
    clientId = crypto.randomUUID();
    localStorage.setItem("lunsj_client_id", clientId);
  }

  // Set clientId on every form that needs it, including forms loaded via HTMX
  function setClientId() {
    document.querySelectorAll('input[name="clientId"]').forEach(function (el) {
      el.value = clientId;
    });
  }

  setClientId();
  document.body.addEventListener("htmx:afterSettle", setClientId);

  // The front page reminder depends on choices that only this browser knows
  document.body.addEventListener("htmx:configRequest", function (e) {
    if (!["/api/mine-anmeldelser", "/api/bekreft-anmeldelse"].includes(e.detail.path)) return;
    const hiddenAt = readStored("lunsj_prompt_hidden_at", 0);
    e.detail.parameters.clientId = clientId;
    e.detail.parameters.regularCanteen = readStored("lunsj_my_canteen", {}).key || "";
    e.detail.parameters.hidePrompt = String(Date.now() - hiddenAt < 30 * 24 * 60 * 60 * 1000);
  });

  document.body.addEventListener("click", function (e) {
    if (!e.target.closest("[data-dismiss-prompt]")) return;
    localStorage.setItem("lunsj_prompt_hidden_at", String(Date.now()));
    document.getElementById("review-prompt").hidden = true;
  });

  // Stars given in the reminder are filled in on the canteen page, until a review is sent
  document.body.addEventListener("change", function (e) {
    if (e.target.name !== "rating" || !e.target.closest("#review-prompt")) return;
    sessionStorage.setItem("lunsj_rating", e.target.value);
    const nextStep = document.getElementById("prompt-next-step");
    if (nextStep) nextStep.hidden = false;
  });
  // Before htmx follows the redirect, which would skip later events
  document.body.addEventListener("htmx:beforeOnLoad", function (e) {
    const sent = e.detail.pathInfo.requestPath === "/api/anmeldelse" && e.detail.xhr.getResponseHeader("HX-Redirect");
    if (sent) sessionStorage.removeItem("lunsj_rating");
  });
  const givenStars = document.getElementById("star-new-" + sessionStorage.getItem("lunsj_rating"));
  if (givenStars) givenStars.checked = true;

  // "Finn kantinen min" leads to the search field
  document.body.addEventListener("click", function (e) {
    if (!e.target.closest("[data-focus-search]")) return;
    const input = document.querySelector('.hero input[name="query"]');
    input.scrollIntoView({ block: "center" });
    input.focus();
  });

  // Replace the empty form with the visitor's own review, if there is one
  function checkExistingReview() {
    const container = document.getElementById("review-form-container");
    if (!container) return;

    const addressKey = encodeURIComponent(container.dataset.addressKey);
    htmx.ajax("GET", "/api/min-anmeldelse/" + addressKey + "?clientId=" + encodeURIComponent(clientId), {
      target: "#review-form-container",
      swap: "innerHTML",
    });
  }

  checkExistingReview();

  // "Nei, skriv ny" links to #skriv-ny, which is loaded after the page
  function openNewReview() {
    const details = document.getElementById("skriv-ny");
    if (location.hash !== "#skriv-ny" || !details) return;
    details.open = true;
    details.scrollIntoView({ block: "center" });
  }

  window.addEventListener("hashchange", openNewReview);
  document.body.addEventListener("htmx:afterSettle", function (e) {
    if (e.detail.target.id === "review-form-container") openNewReview();
  });
  document.body.addEventListener("click", function (e) {
    // Clicking the same link twice does not change the hash
    if (e.target.closest('a[href="#skriv-ny"]')) setTimeout(openNewReview);
  });

  if (document.getElementById("my-reviews")) {
    htmx.ajax("POST", "/api/mine-anmeldelser", {
      target: "#my-reviews",
      swap: "innerHTML",
    });
  }
})();

// Show price input when a payment type radio button is selected
(function () {
  var config = {
    subscription: { label: "Ca. pris (kr/mnd)", placeholder: "f.eks. 850" },
    per_visit: { label: "Ca. pris (kr/lunsj)", placeholder: "f.eks. 85" },
  };

  function handlePaymentTypeChange(e) {
    var radio = e.target;
    if (radio.name !== "paymentType" || !radio.value) return;
    var c = config[radio.value];
    if (!c) return;
    var group = radio.form.querySelector(".price-group");
    if (!group) return;
    var label = group.querySelector("label");
    var input = group.querySelector("input");
    group.style.display = "block";
    if (label) label.textContent = c.label;
    if (input) input.placeholder = c.placeholder;
  }

  document.body.addEventListener("change", handlePaymentTypeChange);
})();

// Keyboard navigation for search results (ARIA combobox)
(function () {
  var input = document.getElementById("search-input");
  if (!input) return;

  var combobox = input.closest('[role="combobox"]');
  var resultsContainer = document.getElementById("search-results");
  var activeIndex = -1;

  function getOptions() {
    return resultsContainer.querySelectorAll('[role="option"]');
  }

  function clearActive() {
    var options = getOptions();
    options.forEach(function (opt) {
      opt.setAttribute("aria-selected", "false");
      opt.classList.remove("is-focused");
    });
    input.setAttribute("aria-activedescendant", "");
    activeIndex = -1;
  }

  function setActive(index) {
    var options = getOptions();
    if (options.length === 0) return;

    clearActive();

    if (index < 0) index = options.length - 1;
    if (index >= options.length) index = 0;

    activeIndex = index;
    var option = options[activeIndex];
    option.setAttribute("aria-selected", "true");
    option.classList.add("is-focused");
    input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }

  function closeResults() {
    resultsContainer.innerHTML = "";
    if (combobox) combobox.setAttribute("aria-expanded", "false");
    clearActive();
  }

  input.addEventListener("keydown", function (e) {
    var options = getOptions();
    if (options.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(activeIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(activeIndex - 1);
    } else if (e.key === "Enter" && activeIndex >= 0) {
      e.preventDefault();
      var option = options[activeIndex];
      var btn = option.querySelector("button");
      if (btn) btn.click();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeResults();
      input.focus();
    }
  });

  // Update aria-expanded, reset active index, and clear spinner when results load
  document.body.addEventListener("htmx:afterSettle", function (evt) {
    if (evt.detail.target === resultsContainer || resultsContainer.contains(evt.detail.target)) {
      activeIndex = -1;
      var hasResults = getOptions().length > 0;
      if (combobox) combobox.setAttribute("aria-expanded", hasResults ? "true" : "false");
      var spinner = document.getElementById("search-spinner");
      if (spinner) spinner.classList.remove("htmx-request");
    }
  });

  resultsContainer.addEventListener("click", function (e) {
    if (e.target.closest("[data-close-results]")) closeResults();
  });

  // Click outside closes results
  document.addEventListener("click", function (e) {
    if (!combobox || !combobox.contains(e.target)) {
      closeResults();
    }
  });
})();

// Reset feedback form on successful submit
(function () {
  var form = document.getElementById("feedback-form");
  if (!form) return;
  form.addEventListener("htmx:afterRequest", function (e) {
    if (e.detail.successful) form.reset();
  });
})();

// Feedback popover aria-expanded sync
(function () {
  var toggle = document.querySelector(".feedback-toggle");
  var popover = document.getElementById("feedback-popover");
  if (!toggle || !popover) return;

  function syncExpanded() {
    var isOpen = popover.hasAttribute("open");
    toggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
  }

  // Override the inline onclick with a proper handler
  toggle.removeAttribute("onclick");
  toggle.addEventListener("click", function () {
    popover.toggleAttribute("open");
    syncExpanded();
  });

  // Cancel button
  var cancelBtn = popover.querySelector('button[type="button"]');
  if (cancelBtn) {
    cancelBtn.removeAttribute("onclick");
    cancelBtn.addEventListener("click", function () {
      popover.removeAttribute("open");
      syncExpanded();
    });
  }

  syncExpanded();
})();

/** localStorage values are only conveniences, so unreadable ones are ignored. */
function readStored(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) || fallback;
  } catch {
    return fallback;
  }
}

// "Nyttig" buttons: the server does not know who is visiting when it renders the
// page, so this browser remembers which reviews it has marked.
(function () {
  const KEY = "lunsj_helpful";

  function syncHelpful() {
    const marked = new Set(readStored(KEY, []));
    const own = document.querySelector(".my-review");
    document.querySelectorAll(".helpful").forEach(function (form) {
      const id = form.dataset.reviewId;
      if (form.dataset.marked === "true") marked.add(id);
      if (form.dataset.marked === "false") marked.delete(id);
      const isMarked = marked.has(id);
      form.querySelector("button").setAttribute("aria-pressed", String(isMarked));
      form.elements.helpful.value = String(!isMarked);
      form.hidden = Boolean(own && own.dataset.reviewId === id);
    });
    localStorage.setItem(KEY, JSON.stringify([...marked]));
  }

  syncHelpful();
  document.body.addEventListener("htmx:afterSettle", syncHelpful);
})();

// "Min faste kantine": chosen on a canteen page, shown as a shortcut on the front page
(function () {
  const KEY = "lunsj_my_canteen";
  const link = document.getElementById("my-canteen-link");
  const button = document.getElementById("my-canteen-button");
  const saved = readStored(KEY, null);

  if (link && saved && saved.key) {
    link.href = "/kantine/" + encodeURIComponent(saved.key);
    link.querySelector("strong").textContent = saved.name;
    link.hidden = false;
  }

  if (button) {
    const canteen = button.parentElement.dataset;
    let isMine = Boolean(saved && saved.key === canteen.addressKey);
    const show = function () {
      button.setAttribute("aria-pressed", String(isMine));
    };
    button.addEventListener("click", function () {
      isMine = !isMine;
      if (isMine) localStorage.setItem(KEY, JSON.stringify({ key: canteen.addressKey, name: canteen.name }));
      else localStorage.removeItem(KEY);
      show();
    });
    show();
    button.hidden = false;
  }
})();

// Share with the device's own menu, or copy the link where there is none
(function () {
  const button = document.getElementById("share-button");
  if (!button) return;
  const status = document.getElementById("share-status");
  const url = location.origin + location.pathname;

  button.addEventListener("click", async function () {
    try {
      if (navigator.share) {
        await navigator.share({ title: document.title, url });
      } else {
        await navigator.clipboard.writeText(url);
        status.textContent = "Lenken er kopiert";
      }
    } catch (err) {
      if (err.name !== "AbortError") status.textContent = "Kopier lenken fra adressefeltet";
    }
  });
  button.hidden = false;
})();
