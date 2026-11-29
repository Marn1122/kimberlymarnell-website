/* Artist page: share buttons and the commission request form. */
(function () {
  var box = document.querySelector('.share');
  var url = box ? box.dataset.url : location.href, title = box ? box.dataset.title : document.title;
  function copy(btn) {
    var done = function () { if (btn) { var t = btn.textContent; btn.textContent = 'Link copied'; setTimeout(function () { btn.textContent = t; }, 1800); } };
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, function () { prompt('Copy this link:', url); });
    else prompt('Copy this link:', url);
  }
  document.querySelectorAll('[data-share]').forEach(function (b) {
    b.addEventListener('click', function () {
      if (navigator.share) navigator.share({ title: title, url: url }).catch(function () {});
      else copy(b);
    });
  });
  document.querySelectorAll('[data-copy]').forEach(function (b) { b.addEventListener('click', function () { copy(b); }); });

  var f = document.getElementById('req');
  if (!f) return;
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    var err = document.getElementById('req-err'), btn = f.querySelector('button[type=submit]');
    var data = {}; new FormData(f).forEach(function (v, k) { data[k] = v; });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email || '')) { err.textContent = 'Please enter a valid email address.'; err.hidden = false; return; }
    if (!data.name || (data.message || '').trim().length < 5) { err.textContent = 'Please add your name and a short message.'; err.hidden = false; return; }
    btn.disabled = true; btn.textContent = 'Sending…';
    fetch('/api/inquiry', { method: 'POST', headers: { 'content-type': 'application/json', 'x-afc': '1' }, body: JSON.stringify(data) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Could not send.'); }); })
      .then(function () { f.hidden = true; document.getElementById('req-ok').hidden = false; })
      .catch(function (x) { err.textContent = x.message; err.hidden = false; btn.disabled = false; btn.textContent = 'Send request'; });
  });
})();
