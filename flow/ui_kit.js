/* Flow Lab UI helpers: element builders, segmented controls, number inputs and a table that only rewrites changed rows.
 * All text goes through textContent, never innerHTML, because every string shown here ultimately comes from a feed or a file. */
(function (g) {
  "use strict";
  var FL = g.FL;
  if (!FL || typeof document === "undefined") return;
  var K = (FL.kit = {});

  K.h = function (tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  K.add = function (parent) { for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]); return parent; };
  K.clear = function (n) { while (n.firstChild) n.removeChild(n.firstChild); };

  K.time = function (ms, secs) { return ms ? FL.et.clock(ms, secs !== false) : "--"; };
  K.signed = function (v) { return (v > 0 ? "+" : "") + v; };
  K.num = function (v, d) { return v == null || !isFinite(v) ? "--" : Number(v).toLocaleString("en-US", { maximumFractionDigits: d == null ? 0 : d, minimumFractionDigits: d == null ? 0 : d }); };
  K.usd = function (v) { return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }); };
  K.dur = function (ms) { var s = Math.round(ms / 1000); return s < 90 ? s + "s" : s < 5400 ? Math.round(s / 60) + "m" : (s / 3600).toFixed(1) + "h"; };

  /* Segmented button group. items: [{ k, t, title? }]. Returns { el, set(k) }. */
  K.seg = function (items, current, onPick, label) {
    var el = K.h("div", "fl-seg"), btns = {};
    el.setAttribute("role", "group"); if (label) el.setAttribute("aria-label", label);
    items.forEach(function (it) {
      var b = K.h("button", "", it.t); b.type = "button"; if (it.title) b.title = it.title;
      b.addEventListener("click", function () { onPick(it.k); });
      btns[it.k] = b; el.appendChild(b);
    });
    function set(k) { Object.keys(btns).forEach(function (x) { btns[x].classList.toggle("active", String(x) === String(k)); btns[x].setAttribute("aria-pressed", String(x) === String(k)); }); }
    set(current);
    return { el: el, set: set };
  };

  /* Labelled number input that commits valid values only and reverts otherwise. */
  K.field = function (label, value, o, onChange) {
    var wrap = K.h("label", "fl-field"), inp = document.createElement("input"), opt = o || {};
    inp.type = "number"; inp.value = value; inp.step = opt.step || 1; if (opt.min != null) inp.min = opt.min; if (opt.max != null) inp.max = opt.max; inp.inputMode = "decimal";
    if (opt.title) wrap.title = opt.title;
    K.add(wrap, K.h("span", "fl-flabel", label), inp);
    inp.addEventListener("change", function () {
      var v = Number(inp.value);
      if (!isFinite(v) || (opt.min != null && v < opt.min) || (opt.max != null && v > opt.max)) { inp.value = inp.getAttribute("data-good") || value; return; }
      inp.setAttribute("data-good", v); onChange(v);
    });
    inp.setAttribute("data-good", value);
    return { el: wrap, input: inp, set: function (v) { inp.value = v; inp.setAttribute("data-good", v); } };
  };

  K.check = function (label, checked, onChange, title) {
    var wrap = K.h("label", "fl-check"), inp = document.createElement("input");
    inp.type = "checkbox"; inp.checked = !!checked; if (title) wrap.title = title;
    inp.addEventListener("change", function () { onChange(inp.checked); });
    K.add(wrap, inp, K.h("span", "", label));
    return { el: wrap, input: inp };
  };

  K.select = function (label, items, current, onPick) {
    var wrap = K.h("label", "fl-field"), sel = document.createElement("select");
    items.forEach(function (it) { var o = document.createElement("option"); o.value = it.k; o.textContent = it.t; sel.appendChild(o); });
    sel.value = current;
    sel.addEventListener("change", function () { onPick(sel.value); });
    K.add(wrap, K.h("span", "fl-flabel", label), sel);
    return { el: wrap, select: sel };
  };

  K.panel = function (title, sub) {
    var p = K.h("section", "fl-panel"), head = K.h("div", "fl-phead"), body = K.h("div", "fl-pbody");
    K.add(head, K.h("h2", "", title)); if (sub) head.appendChild(K.h("span", "fl-psub", sub));
    K.add(p, head, body);
    return { el: p, head: head, body: body, sub: head.querySelector(".fl-psub") };
  };

  /* cols: [{ t, cls? }]. set(rows) where each row is an array of strings or { t, cls, title }, plus optional row.cls. Skips work when nothing changed. */
  K.table = function (cols, emptyText) {
    var wrap = K.h("div", "fl-tablewrap"), tbl = K.h("table", "fl-table"), thead = K.h("thead"), hr = K.h("tr"), tbody = K.h("tbody"), sig = null, empty = K.h("p", "fl-empty", emptyText || "Nothing yet.");
    cols.forEach(function (c) { var th = K.h("th", c.cls || "", c.t); hr.appendChild(th); });
    K.add(thead, hr); K.add(tbl, thead, tbody); K.add(wrap, tbl, empty);
    return {
      el: wrap,
      set: function (rows) {
        var s = JSON.stringify(rows);
        if (s === sig) return;
        sig = s; K.clear(tbody);
        empty.hidden = rows.length > 0; tbl.hidden = !rows.length;
        rows.forEach(function (r) {
          var tr = K.h("tr", r.cls || "");
          (r.cells || r).forEach(function (c, i) {
            var o = typeof c === "object" && c ? c : { t: c }, td = K.h("td", (cols[i] && cols[i].cls || "") + (o.cls ? " " + o.cls : ""), o.t);
            if (o.title) td.title = o.title;
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        });
      }
    };
  };

  K.canvas = function (cls, label) { var c = K.h("canvas", cls); c.setAttribute("role", "img"); c.setAttribute("aria-label", label); return c; };
  K.note = function (text, cls) { return K.h("p", "fl-note " + (cls || ""), text); };
})(globalThis);
