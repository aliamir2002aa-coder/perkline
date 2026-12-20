// Icons, mobile sidebar, copy buttons, PWA install
document.addEventListener("DOMContentLoaded", function () {
  if (window.lucide) lucide.createIcons();

  var menuBtn = document.querySelector(".mobile-menu");
  var sidebar = document.getElementById("sidebar");
  if (menuBtn && sidebar) {
    menuBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      var open = sidebar.classList.toggle("open");
      menuBtn.setAttribute("aria-expanded", open);
    });
    document.addEventListener("click", function (e) {
      if (sidebar.classList.contains("open") && !sidebar.contains(e.target)) {
        sidebar.classList.remove("open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  document.querySelectorAll("[data-copy]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      navigator.clipboard.writeText(btn.getAttribute("data-copy")).then(function () {
        var old = btn.innerHTML;
        btn.textContent = btn.getAttribute("data-copied") || "Copied!";
        setTimeout(function () { btn.innerHTML = old; if (window.lucide) lucide.createIcons(); }, 1500);
      });
    });
  });

  document.querySelectorAll("form[data-confirm]").forEach(function (f) {
    f.addEventListener("submit", function (e) {
      if (!confirm(f.getAttribute("data-confirm"))) e.preventDefault();
    });
  });

  document.querySelectorAll("[data-print]").forEach(function (btn) {
    btn.addEventListener("click", function () { window.print(); });
  });

  document.querySelectorAll("[data-auto-submit]").forEach(function (el) {
    el.addEventListener("change", function () { if (el.form) el.form.submit(); });
  });

  document.querySelectorAll("[data-card-deck]").forEach(function (deck) {
    var cards = deck.querySelectorAll(".lp-card");
    cards.forEach(function (card) {
      card.addEventListener("click", function () {
        cards.forEach(function (c) { c.classList.remove("is-front"); });
        card.classList.add("is-front");
      });
    });
  });
});

// PWA install button
var deferredPrompt = null;
window.addEventListener("beforeinstallprompt", function (e) {
  e.preventDefault();
  deferredPrompt = e;
});
document.addEventListener("click", function (e) {
  var btn = e.target.closest("[data-install]");
  if (!btn) return;
  e.preventDefault();
  if (deferredPrompt) {
    deferredPrompt.prompt();
    deferredPrompt = null;
  } else {
    alert(btn.getAttribute("data-install-help") || "Open your browser menu and choose 'Add to Home Screen'.");
  }
});
if ("serviceWorker" in navigator) {
  window.addEventListener("load", function () { navigator.serviceWorker.register("/sw.js").catch(function () {}); });
}
