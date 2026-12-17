// Admin helpers: copy buttons and confirmations. Everything also works without JS except copying.
(function () {
  function copyText(text, btn) {
    function done(ok) {
      var span = document.createElement('span');
      span.className = 'copy-ok';
      span.setAttribute('role', 'status');
      span.textContent = ok ? 'Copied' : 'Press Ctrl/Cmd+C to copy';
      btn.insertAdjacentElement('afterend', span);
      setTimeout(function () { span.remove(); }, 2000);
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { fallback(); });
    } else { fallback(); }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '-1000px';
      document.body.appendChild(ta); ta.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove(); done(ok);
    }
  }
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-copy],[data-copy-target]');
    if (!btn) return;
    e.preventDefault();
    var text = btn.getAttribute('data-copy');
    if (text === null) {
      var el = document.querySelector(btn.getAttribute('data-copy-target'));
      text = el ? (el.value !== undefined ? el.value : el.textContent) : '';
    }
    copyText(text, btn);
  });
  document.addEventListener('submit', function (e) {
    var f = e.target;
    var msg = f.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    if (f.dataset.submitted === '1') { e.preventDefault(); return; }
    f.dataset.submitted = '1';
    setTimeout(function () { f.dataset.submitted = ''; }, 4000);
  });
  // Selects with data-autosubmit submit their form on change
  document.addEventListener('change', function (e) {
    if (e.target.matches && e.target.matches('select[data-autosubmit]')) e.target.form.submit();
  });
})();
