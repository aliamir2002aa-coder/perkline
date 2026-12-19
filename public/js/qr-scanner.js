// Built-in Camera + Image QR Scanner for Perkline staff (uses BarcodeDetector or jsQR)
(function () {
  function extractCustomerQuery(raw) {
    raw = String(raw || "").trim();
    var m = raw.match(/\/r\/([A-Za-z0-9_-]+)/i);
    if (m) return m[1].toUpperCase();
    return raw;
  }

  var modal = null, video = null, canvas = null, ctx = null, stream = null, raf = null;
  var activeTarget = null, activeSubmit = false, statusEl = null;

  function ensureModal() {
    if (modal) return;
    var wrap = document.createElement("div");
    wrap.className = "qr-modal-backdrop";
    wrap.id = "qr-scanner-modal";
    wrap.hidden = true;
    wrap.innerHTML =
      '<div class="panel qr-modal" role="dialog" aria-modal="true">' +
        '<div class="d-flex justify-content-between align-items-center mb-2">' +
          '<h2 id="qr-modal-title">Scan customer QR</h2>' +
          '<button type="button" class="icon-button" data-qr-close aria-label="Close">&times;</button>' +
        '</div>' +
        '<div class="qr-video-box">' +
          '<video id="qr-video" playsinline muted></video>' +
          '<div class="qr-frame"></div>' +
        '</div>' +
        '<p class="muted tiny mt-2 mb-2" id="qr-status"></p>' +
        '<div class="d-flex gap-2 justify-content-between flex-wrap mt-2">' +
          '<label class="button outline small mb-0" style="cursor:pointer">' +
            '<input type="file" accept="image/*" capture="environment" id="qr-file" hidden>' +
            '<span id="qr-photo-label">Scan from photo</span>' +
          '</label>' +
          '<button type="button" class="button outline small" data-qr-close id="qr-cancel-label">Cancel</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);
    modal = wrap;
    video = wrap.querySelector("#qr-video");
    statusEl = wrap.querySelector("#qr-status");
    canvas = document.createElement("canvas");
    ctx = canvas.getContext("2d", { willReadFrequently: true });

    wrap.addEventListener("click", function (e) {
      if (e.target === wrap || e.target.closest("[data-qr-close]")) closeScanner();
    });

    wrap.querySelector("#qr-file").addEventListener("change", function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var img = new Image();
      img.onload = function () {
        var max = 900;
        var scale = Math.min(1, max / Math.max(img.width, img.height));
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        var data = ctx.getImageData(0, 0, canvas.width, canvas.height);
        var code = window.jsQR && window.jsQR(data.data, data.width, data.height);
        if (code && code.data) onDecoded(code.data);
        else statusEl.textContent = modal.dataset.noQr || "No QR code found in image. Try closer.";
        URL.revokeObjectURL(img.src);
      };
      img.src = URL.createObjectURL(file);
      e.target.value = "";
    });
  }

  function onDecoded(raw) {
    var val = extractCustomerQuery(raw);
    if (!val) return;
    var input = activeTarget;
    var shouldSubmit = activeSubmit;
    closeScanner();
    if (input) {
      input.value = val;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (shouldSubmit && input.form) input.form.submit();
      else input.focus();
    }
  }

  function tick() {
    if (!stream || modal.hidden) return;
    if (video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth > 0) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      var code = window.jsQR && window.jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
      if (code && code.data) return onDecoded(code.data);
    }
    raf = requestAnimationFrame(tick);
  }

  function openScanner(btn) {
    ensureModal();
    activeTarget = document.querySelector(btn.getAttribute("data-scan-into"));
    activeSubmit = btn.getAttribute("data-scan-submit") === "true";
    modal.querySelector("#qr-modal-title").textContent = btn.getAttribute("data-title") || "Scan customer QR";
    modal.querySelector("#qr-photo-label").textContent = btn.getAttribute("data-photo-label") || "Scan from photo";
    modal.querySelector("#qr-cancel-label").textContent = btn.getAttribute("data-cancel-label") || "Cancel";
    modal.dataset.noQr = btn.getAttribute("data-noqr-label") || "No QR code found. Try again.";
    statusEl.textContent = btn.getAttribute("data-starting-label") || "Point the camera at the customer's Perkline QR card…";
    modal.hidden = false;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      statusEl.textContent = btn.getAttribute("data-nocam-label") || "Camera unavailable here — use 'Scan from photo'.";
      return;
    }
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
      .then(function (s) {
        if (modal.hidden) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s;
        video.srcObject = s;
        video.play().catch(function () {});
        raf = requestAnimationFrame(tick);
      })
      .catch(function () {
        statusEl.textContent = btn.getAttribute("data-nocam-label") || "Camera permission blocked — allow camera or use 'Scan from photo'.";
      });
  }

  function closeScanner() {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    if (stream) {
      stream.getTracks().forEach(function (t) { t.stop(); });
      stream = null;
    }
    if (video) video.srcObject = null;
    if (modal) modal.hidden = true;
  }

  document.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-scan-into]");
    if (!btn) return;
    e.preventDefault();
    openScanner(btn);
  });
})();
