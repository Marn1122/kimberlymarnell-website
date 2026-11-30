/* Artist page: live price and secure checkout. Prices are always re-calculated on the server. */
(function () {
  var f = document.getElementById('ord'); if (!f) return;
  var q = document.getElementById('ord-q'), err = document.getElementById('ord-err'), btn = document.getElementById('ord-btn');
  function data() { var d = { slug: f.dataset.slug }; new FormData(f).forEach(function (v, k) { d[k] = v; }); d.rush = !!f.querySelector('[name=rush]:checked'); d.agree = !!f.querySelector('[name=agree]:checked'); return d; }
  function m(c) { return '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 }); }
  function post(path, d) { return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-afc': '1' }, body: JSON.stringify(d) }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Something went wrong.'); return j; }); }); }
  function upd() {
    post('/api/quote', data()).then(function (j) {
      var L = [['Painting', j.base]]; if (j.extra) L.push(['Extra people or pets', j.extra]); if (j.rush) L.push(['Rush', j.rush]);
      q.innerHTML = L.map(function (l) { return '<div class="row"><span>' + l[0] + '</span><span>' + m(l[1]) + '</span></div>'; }).join('') +
        '<div class="row"><span>Total</span><b>' + m(j.total) + '</b></div>' +
        '<div class="row due"><span>' + (j.full ? 'Due today (paid in full)' : 'Deposit due today (50%)') + '</span><span>' + m(j.due) + '</span></div>' +
        (j.full ? '' : '<div class="row muted"><span>Balance when it’s finished</span><span>' + m(j.total - j.due) + '</span></div><div class="row muted" style="font-size:13px"><span>Your painting ships once the balance is paid.</span></div>');
    }).catch(function () { q.innerHTML = ''; });
  }
  f.addEventListener('change', upd); upd();
  f.addEventListener('submit', function (e) {
    e.preventDefault(); err.hidden = true; btn.disabled = true; btn.textContent = 'Opening secure checkout…';
    post('/api/order', data()).then(function (j) { location.href = j.url; })
      .catch(function (x) { err.textContent = x.message; err.hidden = false; btn.disabled = false; btn.textContent = 'Continue to secure payment'; });
  });
  if (/[?&]cancelled=1/.test(location.search)) { err.textContent = 'Payment cancelled. Nothing was charged.'; err.hidden = false; }
})();
