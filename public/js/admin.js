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
  // "Select all" checkbox: <input type="checkbox" data-check-all="ids">
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t.matches || !t.matches('[data-check-all]')) return;
    var form = t.form || document;
    var boxes = form.querySelectorAll('input[type=checkbox][name="' + t.getAttribute('data-check-all') + '"]');
    for (var i = 0; i < boxes.length; i++) boxes[i].checked = t.checked;
  });

  // Template picker on the prospect email page fills subject/body (server preview still renders variables).
  document.addEventListener('change', function (e) {
    var sel = e.target;
    if (!sel.matches || !sel.matches('[data-template-select]')) return;
    var dataEl = document.getElementById('template-data');
    if (!dataEl) return;
    var list; try { list = JSON.parse(dataEl.textContent); } catch (err) { return; }
    var tpl = list.filter(function (t) { return t.id === sel.value; })[0];
    if (!tpl) return;
    var form = sel.form;
    var subj = form.querySelector('[data-template-subject]');
    var body = form.querySelector('[data-template-body]');
    var dirty = (subj && subj.value && subj.defaultValue !== subj.value) || (body && body.value && body.defaultValue !== body.value);
    if (dirty && !window.confirm('Replace the current message with this template?')) return;
    if (subj) { subj.value = tpl.subject; subj.defaultValue = tpl.subject; }
    if (body) { body.value = tpl.body; body.defaultValue = tpl.body; }
  });

  // Pipeline board: drag cards between stage columns (keyboard/no-JS users use the per-card select).
  function initBoard(board) {
    var csrf = board.getAttribute('data-csrf');
    var status = document.querySelector('[data-board-status]');
    var dragged = null;
    board.addEventListener('dragstart', function (e) {
      var card = e.target.closest && e.target.closest('.board__card');
      if (!card) return;
      dragged = card;
      card.classList.add('is-dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', card.getAttribute('data-id')); } catch (err) { /* IE */ }
    });
    board.addEventListener('dragend', function () {
      if (dragged) dragged.classList.remove('is-dragging');
      dragged = null;
      var over = board.querySelectorAll('.is-over');
      for (var i = 0; i < over.length; i++) over[i].classList.remove('is-over');
    });
    board.addEventListener('dragover', function (e) {
      var col = e.target.closest && e.target.closest('.board__col');
      if (!col || !dragged) return;
      e.preventDefault();
      col.classList.add('is-over');
    });
    board.addEventListener('dragleave', function (e) {
      var col = e.target.closest && e.target.closest('.board__col');
      if (col && !col.contains(e.relatedTarget)) col.classList.remove('is-over');
    });
    board.addEventListener('drop', function (e) {
      var col = e.target.closest && e.target.closest('.board__col');
      if (!col || !dragged) return;
      e.preventDefault();
      col.classList.remove('is-over');
      var card = dragged;
      var from = card.closest('.board__col');
      var stage = col.getAttribute('data-stage');
      if (from === col) return;
      if ((stage === 'do_not_contact' || stage === 'customer') && !window.confirm(stage === 'customer' ? 'Convert this prospect to a customer?' : 'Mark as Do Not Contact? Their email is added to the suppression list.')) return;
      var list = col.querySelector('[data-drop]');
      list.insertBefore(card, list.firstChild);
      setCount(from, -1); setCount(col, 1);
      var name = (card.querySelector('.board__name') || {}).textContent || 'Prospect';
      var body = new URLSearchParams(); body.set('stage', stage);
      fetch('/admin/prospects/' + card.getAttribute('data-id') + '/stage', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json', 'x-csrf-token': csrf },
        body: body.toString(),
      }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok && j.ok, j: j }; }); })
        .then(function (res) {
          if (!res.ok) throw new Error(res.j && res.j.error || 'failed');
          var sel = card.querySelector('select[name=stage]'); if (sel) sel.value = res.j.stage;
          if (status) status.textContent = name + ' moved to ' + res.j.label + '.';
        })
        .catch(function () {
          var back = from.querySelector('[data-drop]'); back.insertBefore(card, back.firstChild);
          setCount(from, 1); setCount(col, -1);
          if (status) status.textContent = 'Could not move ' + name + '. Please try again.';
        });
    });
    function setCount(col, d) {
      var el = col.querySelector('[data-count]');
      if (el) el.textContent = String(Math.max(0, parseInt(el.textContent, 10) + d));
    }
  }
  var boards = document.querySelectorAll('[data-board]');
  for (var b = 0; b < boards.length; b++) initBoard(boards[b]);
})();
