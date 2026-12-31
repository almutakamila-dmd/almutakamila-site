(function () {
  var KEY = "sitec-v1", GUARD = "sitec-guard";
  try { var raw = localStorage.getItem(KEY); if (raw) window.__SITE_CONTENT__ = JSON.parse(raw); } catch (e) {}
  function refresh() {
    try {
      var x = new XMLHttpRequest();
      x.open("GET", "/api/content", true);
      x.onload = function () {
        if (x.status !== 200) return;
        var d; try { d = JSON.parse(x.responseText); } catch (e) { return; }
        var cur = null; try { cur = JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) {}
        var curV = (cur && cur.__v) || 0, newV = d.version || 0;
        if (!d.content) { if (cur) { try { localStorage.removeItem(KEY); } catch (e) {} if (!sessionStorage.getItem(GUARD)) { sessionStorage.setItem(GUARD, "1"); location.reload(); } } return; }
        if (newV !== curV) {
          var store = Object.assign({}, d.content, { __v: newV });
          try { localStorage.setItem(KEY, JSON.stringify(store)); } catch (e) {}
          if (!sessionStorage.getItem(GUARD)) { sessionStorage.setItem(GUARD, "1"); location.reload(); }
        }
      };
      x.send();
    } catch (e) {}
  }
  refresh();
  document.addEventListener("DOMContentLoaded", function () {
    var st = document.createElement("style");
    st.textContent = "#admin-photos .ap-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;max-width:1180px;margin:26px auto 0}" +
      "#admin-photos .ap-card{margin:0;background:#171310;border:1px solid rgba(217,185,106,.22);border-radius:16px;overflow:hidden}" +
      "#admin-photos .ap-card img{display:block;width:100%;aspect-ratio:4/5;object-fit:cover}" +
      "#admin-photos .ap-card figcaption{padding:10px 14px;text-align:center;color:#efe6d2;font-size:15px}" +
      "@media(max-width:900px){#admin-photos .ap-grid{grid-template-columns:repeat(2,1fr)}}" +
      "@media(max-width:520px){#admin-photos .ap-grid{grid-template-columns:1fr}}";
    document.head.appendChild(st);
    var tries = 0;
    var iv = setInterval(function () {
      tries++;
      var c = window.__SITE_CONTENT__, photos = c && c.photos;
      if (photos && photos.length) {
        var anchor = document.querySelector(".lux-contact");
        if (anchor && !document.getElementById("admin-photos")) {
          var sec = document.createElement("section");
          sec.id = "admin-photos"; sec.dir = "rtl"; sec.className = "lux-section";
          sec.innerHTML = '<p class="lux-eyebrow">جديد أعمالنا</p><h2 class="lux-h2 lux-serif">أحدث الصور</h2><div class="ap-grid">' +
            photos.map(function (p) { return '<figure class="ap-card"><img src="' + p.url + '" alt="' + (p.caption || "") + '" loading="lazy"><figcaption>' + (p.caption || "") + '</figcaption></figure>'; }).join("") + "</div>";
          anchor.parentNode.insertBefore(sec, anchor);
        }
      }
      if (tries > 60) clearInterval(iv);
    }, 500);
  });
})();
