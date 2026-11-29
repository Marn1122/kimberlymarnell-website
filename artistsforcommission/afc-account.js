/* Shared helpers for artist accounts: API calls and image shrinking before upload. */
(function (g) {
  function api(path, opts) {
    opts = opts || {};
    var h = { 'x-afc': '1' };
    var body = opts.body;
    if (body && !(body instanceof Blob)) { h['content-type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(path, { method: opts.method || (body ? 'POST' : 'GET'), headers: h, body: body, credentials: 'same-origin' })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok) { var e = new Error(j.error || 'Something went wrong. Please try again.'); e.status = r.status; throw e; }
          return j;
        });
      });
  }
  /* Resize to at most 1600 px on the long side and save as JPEG, so uploads are small and fast. */
  function shrink(file) {
    return new Promise(function (ok, no) {
      var img = new Image(), u = URL.createObjectURL(file);
      img.onload = function () {
        var max = 1600, s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        var w = Math.round(img.naturalWidth * s), h = Math.round(img.naturalHeight * s);
        var c = document.createElement('canvas'); c.width = w; c.height = h;
        var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(u);
        (function save(q) {
          c.toBlob(function (b) {
            if (!b) return no(new Error('Could not read that image.'));
            if (b.size > 1800000 && q > 0.5) return save(q - 0.1);
            ok({ blob: b, w: w, h: h });
          }, 'image/jpeg', q);
        })(0.86);
      };
      img.onerror = function () { URL.revokeObjectURL(u); no(new Error('Could not read that image. Please use a JPG or PNG.')); };
      img.src = u;
    });
  }
  function upload(file) {
    return shrink(file).then(function (r) { return api('/api/images?w=' + r.w + '&h=' + r.h, { method: 'POST', body: r.blob }); });
  }
  g.AFCA = { api: api, shrink: shrink, upload: upload, SUBJECTS: ['Person', 'Pet', 'House', 'Something else'], SURFACES: ['Glass', 'Mugs & glassware', 'Needlepoint canvas'],
    MEDIUMS: ['Oil', 'Acrylic', 'Watercolor', 'Gouache', 'Pastel', 'Charcoal & pencil', 'Digital'] };
})(window);
