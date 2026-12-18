// Order form progressive enhancement (the form works without JavaScript).
(function () {
  var form = document.querySelector('[data-order-form]');
  if (!form) return;

  // Show the "what do you need" field for quotes (CSS :has handles modern browsers; this covers the rest)
  var quoteField = form.querySelector('[data-quote-field]');
  var quoteText = quoteField && quoteField.querySelector('textarea');
  function syncQuote() {
    var checked = form.querySelector('input[name="package"]:checked');
    var isQuote = !!(checked && checked.hasAttribute('data-quote'));
    if (quoteField) quoteField.classList.toggle('is-visible', isQuote);
    if (quoteText) quoteText.required = isQuote;
  }
  form.addEventListener('change', function (e) {
    if (e.target && e.target.name === 'package') {
      syncQuote();
      if (e.target.hasAttribute('data-quote') && quoteText && !quoteText.value) quoteText.focus();
    }
  });
  syncQuote();

  // File name display
  var fileInput = form.querySelector('[data-file-input]');
  var fileName = form.querySelector('[data-file-name]');
  if (fileInput && fileName) {
    fileInput.addEventListener('change', function () {
      var n = fileInput.files ? fileInput.files.length : 0;
      fileName.textContent = n === 0 ? 'No file chosen' : n === 1 ? fileInput.files[0].name : n + ' files selected';
    });
  }

  // Prevent double submission
  var submitting = false;
  var btn = form.querySelector('[data-submit]');
  form.addEventListener('submit', function (e) {
    if (submitting) { e.preventDefault(); return; }
    submitting = true;
    if (btn) {
      btn.textContent = 'Sending…';
      btn.setAttribute('aria-disabled', 'true');
      // Disable after the submit has been dispatched so the button value is not lost
      setTimeout(function () { btn.disabled = true; }, 0);
    }
  });
  // Re-enable if the page is restored from the back/forward cache
  window.addEventListener('pageshow', function (e) {
    if (e.persisted && btn) { submitting = false; btn.disabled = false; btn.removeAttribute('aria-disabled'); btn.textContent = 'Get My Print Order Started'; }
  });

  // Move focus to the error summary after a failed submission
  var summary = form.querySelector('[data-error-summary]');
  if (summary) {
    // Wait for the #order fragment scroll to finish, which otherwise resets focus to the body.
    var focusSummary = function () {
      setTimeout(function () {
        summary.focus({ preventScroll: true });
        var firstInvalid = form.querySelector('[aria-invalid="true"]');
        (firstInvalid || summary).scrollIntoView({ block: 'center' });
      }, 0);
    };
    if (document.readyState === 'complete') focusSummary();
    else window.addEventListener('load', focusSummary);
  }
})();
