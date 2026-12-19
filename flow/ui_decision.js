/* Top of the Signals tab: the trade decision, the exit warning for a position you say you hold, and the plain-English read.
 * Everything shown comes from FL.explain / FL.control; this file only draws it. textContent only. */
(function (g) {
  "use strict";
  var FL = g.FL, K = FL && FL.kit;
  if (!K || typeof document === "undefined") return;
  var h = K.h, add = K.add;

  function tone(bias) { return bias === "BULLISH" ? "pos" : bias === "BEARISH" ? "neg" : ""; }

  function card(hub, r) {
    var el = h("article", "fl-read " + tone(r.bias)), top = h("div", "fl-setuptop");
    add(top, h("span", "fl-chip " + tone(r.bias), r.bias), h("span", "fl-chip " + (r.action === "WAIT" ? "warn" : tone(r.bias)), r.action), h("span", "fl-time", r.ts ? K.time(r.ts) : ""));
    add(el, top, h("p", "fl-readwhat", r.what), h("p", "fl-readmean", r.meaning), h("p", "fl-readconf", r.confirm));
    return el;
  }

  function list(title, items, empty) {
    var box = h("div"), ul = h("ul", "fl-evlist");
    items.slice(0, 5).forEach(function (t) { add(ul, h("li", "", t)); });
    add(box, h("h3", "", title), items.length ? ul : h("p", "fl-empty", empty));
    return box;
  }

  function decisionCard(hub, d) {
    var el = h("article", "fl-decision " + tone(d.bias)), top = h("div", "fl-setuptop"), grid = h("div", "fl-setupgrid");
    add(top, h("span", "fl-dir " + tone(d.bias), "BIAS " + d.bias), h("span", "fl-chip " + (d.state === "CONFIRMED" ? tone(d.bias) : d.state === "DEVELOPING" ? "warn" : ""), d.dir && d.state !== "NO SETUP" ? d.state + " " + d.dir : d.state),
      h("span", "fl-chip " + (d.action === "WAIT" ? "warn" : tone(d.bias)), d.action), h("span", "fl-time", "Flow: " + d.control + (d.weakening ? ", " + d.weakening + " weakening" : "") + ". Evidence score L " + d.scoreLong + " / S " + d.scoreShort + " (not a probability)"));
    function kv(k, v) { add(grid, add(h("div", "fl-kv"), h("span", "k", k), h("span", "v mono", v))); }
    var p = d.plan;
    if (p) {
      kv(d.state === "CONFIRMED" ? "Entry" : "Potential entry", p.price.toFixed(2));
      kv("Stop", p.invalidation.toFixed(2) + " (" + p.stopPoints.toFixed(2) + " pts, " + K.usd(FL.dollars(hub, p.stopTicks)) + ")");
      p.targets.forEach(function (t, i) { kv("Target " + (i + 1), (t.tick * hub.tick).toFixed(2) + " (" + t.name + ")"); });
      kv("Risk / reward", "1 : " + p.rr);
      kv("Invalid if", (p.dir === "LONG" ? "price trades at or below " : "price trades at or above ") + p.invalidation.toFixed(2));
    }
    var cols = h("div", "fl-two");
    add(cols, list("Supporting evidence", d.supporting, "None yet."), list("Conflicting evidence", d.conflicting, "None."));
    add(el, top, h("p", "fl-readconf", "Confirmation: " + d.confirm), p ? grid : h("p", "fl-note", "No plan yet: a plan appears once at least two kinds of evidence agree."), cols);
    return el;
  }

  /* app.position = null | { dir, invalidTick? }. Returns { el, update(hub) }. */
  FL.decisionUI = function (app) {
    var root = h("div", "fl-decide"), main = h("div"), exit = h("div"), reads = h("div", "fl-reads"), bar = h("div", "fl-bar"), sig = "";
    var seg = K.seg([{ k: "flat", t: "Flat" }, { k: "LONG", t: "I am long" }, { k: "SHORT", t: "I am short" }], "flat", function (k) {
      var setup = app.hub && app.hub.mod.sig.setups.filter(function (s) { return s.status === "active" && s.dir === k; })[0];
      app.position = k === "flat" ? null : { dir: k, invalidTick: setup ? setup.invalidTick : null };
      seg.set(k); sig = "";
    }, "My position");
    add(bar, h("span", "fl-flabel", "My position (for exit warnings)"), seg.el);
    add(root, main, bar, exit, h("h3", "", "What is happening now"), reads);
    return {
      el: root,
      update: function (hub) {
        seg.set(app.position ? app.position.dir : "flat");
        if (hub.stats.trades < 300 || hub.lastTick == null) { if (sig !== "wait") { sig = "wait"; K.clear(main); K.clear(exit); K.clear(reads); add(main, h("p", "fl-note", "Collecting data: readings start after 300 trades.")); } return; }
        if (FL.explain.stale(hub, { replay: !!app.rp, source: app.s.source, state: app.fs.state, now: Date.now() })) {
          if (sig !== "stale") { sig = "stale"; K.clear(main); K.clear(exit); K.clear(reads); add(main, h("p", "fl-exit confirmed", "DATA STALE: the feed is not delivering. No bias or exit advice until it recovers; check price on your platform.")); }
          return;
        }
        var d = FL.explain.decision(hub), a = FL.control.advise(hub, app.position || null), now = FL.explain.current(hub);
        app.position = FL.control.latch(app.position, a);
        var key = JSON.stringify([hub.symbol, d, a, now]);
        if (key === sig) return;
        sig = key; K.clear(main); K.clear(exit); K.clear(reads);
        add(main, decisionCard(hub, d));
        if (app.position) {
          var box = h("div", "fl-exit " + a.level), ul = h("ul", "fl-evlist");
          a.reasons.forEach(function (t) { add(ul, h("li", "", t)); });
          add(box, h("strong", "", a.title), ul); add(exit, box);
        }
        if (!now.length) add(reads, h("p", "fl-empty", "Nothing notable right now. Waiting is the correct read."));
        now.forEach(function (r) { add(reads, card(hub, r)); });
      }
    };
  };
})(globalThis);
