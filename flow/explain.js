/* Plain-English reading of what the detectors already found. Every answer has the same five parts:
 *   what (is happening), meaning, bias (BULLISH / BEARISH / NEUTRAL), action (CONSIDER BUY / CONSIDER SELL / WAIT) and confirm.
 * It detects nothing itself. "CONSIDER" only appears once price has confirmed; a single event on its own says WAIT.
 * Also used by the Order Flow and Futures Desk alert lists through fromText(). */
(function (g) {
  "use strict";
  var FL = (g.FL = g.FL || {});
  var X = (FL.explain = {});

  function out(what, meaning, bias, action, confirm) { return { what: what, meaning: meaning, bias: bias, action: action, confirm: confirm }; }
  function biasOf(dir) { return dir === "LONG" ? "BULLISH" : "BEARISH"; }
  function consider(dir) { return dir === "LONG" ? "CONSIDER BUY" : "CONSIDER SELL"; }
  function px(hub, tick) { return FL.fmtPx(hub, tick); }

  var STALE_MS = 60000;

  /* An event older than its useful life is history, never an instruction. */
  function aged(hub, ts, maxMs, r) {
    if (!(hub.lastTs - ts > maxMs)) return r;
    return out("EARLIER: " + r.what, "Old event, no longer actionable.", "NEUTRAL", "WAIT", "Look at the current readings instead.");
  }

  /* True when a live source is disconnected or quiet, so nothing on screen should be acted on. */
  X.stale = function (hub, feed) {
    if (feed.replay || feed.source === "sim") return false;
    return feed.state !== "live" || feed.now - hub.lastTs > STALE_MS;
  };

  /* The local swing price must break in the direction of the idea. */
  function confirmation(hub, dir) {
    var sw = FL.control && FL.control.swing(hub), long = dir === "LONG";
    if (!sw) return { done: false, text: "Wait for price to break the next local swing " + (long ? "high" : "low") + "." };
    var tick = long ? sw.hi : sw.lo, done = long ? hub.lastTick > tick : hub.lastTick < tick;
    return { done: done, text: done ? "Confirmed: price broke the local swing " + (long ? "high " : "low ") + px(hub, tick) + "." : "Wait for price to break " + (long ? "above the local swing high " : "below the local swing low ") + px(hub, tick) + "." };
  }

  X.absorption = function (hub, e) { return aged(hub, e.updated, 90000, absorption(hub, e)); };
  function absorption(hub, e) {
    var long = e.dir === "LONG", at = px(hub, e.tick);
    if (long ? hub.lastTick < e.tick - 2 : hub.lastTick > e.tick + 2) {
      return out("LEVEL BROKEN: price pushed through " + at + " where " + (long ? "buyers" : "sellers") + " were absorbing.", "The passive side gave way, so do not fade this move.", "NEUTRAL", "WAIT", "Wait for a new level to hold before taking a side.");
    }
    var strength = e.conf >= 70 ? "Strong" : e.conf >= 55 ? "Moderate" : "Weak", c = confirmation(hub, e.dir);
    var what = e.kind === "exhaustion" ? (long ? "SELLERS ARE EXHAUSTED AT " : "BUYERS ARE EXHAUSTED AT ") + at + "." : (long ? "BUYERS ARE ABSORBING AGGRESSIVE SELLING AT " : "SELLERS ARE ABSORBING AGGRESSIVE BUYING AT ") + at + ".";
    return out(what, strength + (e.kind === "exhaustion" ? " exhaustion" : " absorption") + "; price is holding the level. Potential " + e.dir + " reversal.", biasOf(e.dir), c.done ? consider(e.dir) : "WAIT", c.text);
  }

  X.divergence = function (hub, e) { return aged(hub, e.ts, 180000, divergence(hub, e)); };
  function divergence(hub, e) {
    var long = e.dir === "LONG", c = confirmation(hub, e.dir), hidden = e.type === "hidden";
    var what = hidden ? (long ? "BUYERS ARE STILL IN CONTROL OF THIS PULLBACK" : "SELLERS ARE STILL IN CONTROL OF THIS BOUNCE") : (long ? "SELLING PRESSURE IS WEAKENING" : "BUYING PRESSURE IS WEAKENING");
    return out(what + " (" + e.tf + " CVD).", (hidden ? "Trend continuation" : (long ? "Buyers may be taking control" : "Sellers may be taking control")) + ". Potential " + e.dir + " setup.", biasOf(e.dir), c.done ? consider(e.dir) : "WAIT", c.text);
  }

  X.auction = function (hub, e) { return aged(hub, e.updated, 180000, auction(hub, e)); };
  function auction(hub, e) {
    var long = e.dir === "LONG", at = px(hub, e.tick);
    if (e.status === "failed") return out("FAILED AUCTION INVALIDATED at " + at + ": price went back beyond the sweep extreme.", "The break is being accepted after all.", "NEUTRAL", "WAIT", "Drop the reversal idea; wait for a new setup.");
    var trapped = e.trapped ? " " + FL.sz(hub, e.trapped.vol) + " " + e.trapped.side.toUpperCase() + " ARE TRAPPED " + (long ? "below" : "above") + " it and may be forced out." : "";
    var done = e.status === "confirmed";
    return out("LIQUIDITY SWEEP / FAILED AUCTION " + (long ? "below " : "above ") + (e.name || "the level") + " " + at + ".", "Price ran the stops and could not stay there." + trapped, biasOf(e.dir), done ? consider(e.dir) : "WAIT",
      done ? "Confirmed. Invalid if price returns to " + px(hub, e.extreme) + "." : "Wait for price to break " + (long ? "above " : "below ") + px(hub, e.confirmTick) + ". Invalid beyond " + px(hub, e.extreme) + ".");
  }

  X.unfinished = function (hub, u) {
    return out("UNFINISHED AUCTION at the " + u.side + " " + px(hub, u.tick) + ".", "Both sides still traded at the extreme, so price often revisits it. A target, not an entry.", "NEUTRAL", "WAIT", "Use it as a target; it clears once price trades " + (u.side === "high" ? "above" : "below") + " it.");
  };

  X.tape = function (hub, e) { return aged(hub, e.ts, 30000, tape(hub, e)); };
  function tape(hub, e) {
    var dir = e.side === "buy" ? "LONG" : "SHORT", who = e.side === "buy" ? "BUYERS" : "SELLERS";
    if (e.type === "large") return out("LARGE " + e.side.toUpperCase() + " print at " + px(hub, e.tick) + ".", "One big trade is not a signal by itself.", "NEUTRAL", "WAIT", "Watch whether price follows it or it gets absorbed.");
    if (e.type === "exhaust") {
      var opp = dir === "LONG" ? "SHORT" : "LONG", c = confirmation(hub, opp);
      return out((e.side === "buy" ? "BUYING" : "SELLING") + " PRESSURE IS WEAKENING.", "The run is losing fuel. " + e.text, biasOf(opp), "WAIT", c.text);
    }
    /* Momentum by itself is never an entry, so this always says WAIT; the decision card combines it with other evidence. */
    return out(who + " ARE " + (e.type === "sweep" ? "SWEEPING THE BOOK" : e.type === "accel" ? "ACCELERATING" : "HITTING HARD") + ".", "Momentum to the " + (dir === "LONG" ? "upside" : "downside") + ". " + e.text, biasOf(dir), "WAIT", "Do not chase: wait for price to hold " + (dir === "LONG" ? "above" : "below") + " these prices. If it stalls here instead, it is being absorbed.");
  }

  X.liquidity = function (hub, a) { return aged(hub, a.ts, 60000, liquidity(hub, a)); };
  function liquidity(hub, a) {
    var bid = a.side === "bid", dir = bid ? "LONG" : "SHORT", at = px(hub, a.tick);
    if (a.type === "iceberg") return out((bid ? "A HIDDEN BUYER" : "A HIDDEN SELLER") + " MAY BE RELOADING AT " + at + " (iceberg candidate).", "The level keeps refilling after trades. Depth data cannot prove an iceberg.", biasOf(dir), "WAIT", confirmation(hub, dir).text);
    if (a.type === "pull") return out((bid ? "SUPPORT" : "RESISTANCE") + " WAS PULLED at " + at + ".", "Resting orders left without trading, so price can move " + (bid ? "down" : "up") + " more easily.", bid ? "BEARISH" : "BULLISH", "WAIT", "Wait for aggressive trades to actually push through.");
    if (a.type === "spoof") return out("ORDERS ON THE " + a.side.toUpperCase() + " SIDE KEEP VANISHING.", "Possible spoofing; do not rely on that side's size.", "NEUTRAL", "WAIT", "Trust executed volume, not displayed size.");
    return out("LARGE " + (bid ? "BID" : "OFFER") + " APPEARED at " + at + ".", "Displayed " + (bid ? "support" : "resistance") + "; it can be pulled.", biasOf(dir), "WAIT", "Wait to see it trade and hold.");
  }

  /* Text alerts from the Order Flow and Futures Desk views. Returns null for notes that need no interpretation. */
  X.fromText = function (text) {
    var t = String(text || ""), m;
    function dirOf(buyish) { return buyish ? "BULLISH" : "BEARISH"; }
    if ((m = /Aggressive (buy|sell) sweep/i.exec(t))) return out("", (m[1] === "buy" ? "Buyers" : "Sellers") + " took out several levels at once.", dirOf(m[1] === "buy"), "WAIT", "Enter only if price holds beyond the swept levels; a quick return means a trap.");
    if (/Iceberg|liquidity wall/i.test(t)) { var onBid = /\bbid\b/i.test(t); return out("", "Large resting " + (onBid ? "buy" : "sell") + " interest is acting as " + (onBid ? "support" : "resistance") + ".", dirOf(onBid), "WAIT", "Wait for price to reject the level and break the local swing."); }
    if (/Liquidity pulled from the (bid|offer)/i.test(t)) { var b = /from the bid/i.test(t); return out("", (b ? "Support" : "Resistance") + " was removed without trading.", dirOf(!b), "WAIT", "Wait for trades to push through."); }
    if ((m = /(Bearish|Bullish)[^:]*divergence/i.exec(t))) return out("", m[1].toLowerCase() === "bearish" ? "Buying pressure is weakening at the high." : "Selling pressure is weakening at the low.", dirOf(m[1].toLowerCase() === "bullish"), "WAIT", "Wait for price to break the local swing " + (m[1].toLowerCase() === "bullish" ? "high." : "low."));
    if ((m = /Stacked (buy|sell) imbalance/i.exec(t))) return out("", (m[1] === "buy" ? "Buyers" : "Sellers") + " were one-sided across several prices.", dirOf(m[1] === "buy"), "WAIT", "Look for a retest of the stack to hold.");
    if ((m = /Opening range breakout (above|below)/i.exec(t))) return out("", "Price left the opening range.", dirOf(m[1] === "above"), "WAIT", "Wait for a hold outside the range or a retest.");
    if (/^Absorption at/i.test(t)) return out("", "Heavy volume with little movement: one side is absorbing.", "NEUTRAL", "WAIT", "Trade the side that breaks out of this bar's range.");
    if (/large print|Block (buy|sell) print/i.test(t)) return out("", "A big trade on its own is not a signal.", "NEUTRAL", "WAIT", "Watch whether price follows or absorbs it.");
    return null;
  };

  /* Interpretation for a Flow Desk alert, looked up from the event it came from. */
  X.forAlert = function (hub, a) {
    function find(list) { return (list || []).filter(function (e) { return e.id === a.eventId; })[0]; }
    var e;
    if (a.module === "abs" && (e = find(hub.mod.abs.events))) return X.absorption(hub, e);
    if (a.module === "auc" && (e = find(hub.mod.auc.events))) return X.auction(hub, e);
    if (a.module === "tape") { e = hub.mod.tape.events.filter(function (x) { return x.ts === a.ts && x.type === a.type; })[0]; if (e) return X.tape(hub, e); }
    if (a.module === "liq" && a.price != null) return X.liquidity(hub, { ts: a.ts, type: a.type, side: a.side === "buy" ? "bid" : "ask", tick: Math.round(a.price / hub.tick) });
    if (a.module === "cvd" && (e = find(hub.mod.cvd.events))) return X.divergence(hub, e);
    return X.fromText(a.text);
  };

  /* The newest readable events, one per detector, newest first. */
  X.current = function (hub) {
    var now = hub.lastTs, list = [];
    function take(ts, maxAge, read) { if (now - ts <= maxAge) { var r = read(); r.ts = ts; list.push(r); } }
    var a = hub.mod.abs.events[0], c = hub.mod.cvd.events[0], q = hub.mod.auc.events[0], u = hub.mod.auc.unfinished[0], t = hub.mod.tape.events.filter(function (e) { return e.type !== "large"; })[0], l = hub.mod.liq.alerts[0];
    if (q) take(q.updated, 180000, function () { return X.auction(hub, q); });
    if (a) take(a.updated, 90000, function () { return X.absorption(hub, a); });
    if (c) take(c.ts, 180000, function () { return X.divergence(hub, c); });
    if (t) take(t.ts, 30000, function () { return X.tape(hub, t); });
    if (l) take(l.ts, 30000, function () { return X.liquidity(hub, l); });
    if (u) take(u.ts, 600000, function () { return X.unfinished(hub, u); });
    return list.sort(function (x, y) { return y.ts - x.ts; });
  };

  /* The trade decision: bias, whether a setup is developing or confirmed, evidence for and against, and the plan. */
  X.decision = function (hub) {
    var g1 = FL.sig.gather(hub), cfg = hub.cfg.sig, last = hub.mod.sig.last || {}, p = FL.control.pressure(hub);
    var L = (last.LONG && last.LONG.score) || 0, S = (last.SHORT && last.SHORT.score) || 0;
    var active = hub.mod.sig.setups.filter(function (s) { return s.status === "active"; })[0] || null;
    var dir = active ? active.dir : Math.abs(L - S) >= 15 ? (L > S ? "LONG" : "SHORT") : p.control === "buyers" ? "LONG" : p.control === "sellers" ? "SHORT" : null;
    var info = dir ? last[dir] : null, developing = !active && !!info && info.types.length >= 2 && info.score >= 0.6 * cfg.minScore;
    var plan = active || (developing ? FL.sig.preview(hub, dir) : null);
    /* CONFIRMED needs a qualified setup AND price through the local swing AND flow not against it. */
    var c = dir ? confirmation(hub, dir) : null, against = p.control === (dir === "LONG" ? "sellers" : "buyers"), confirmed = !!active && c.done && !against;
    var need = !dir ? "Wait for one side to take control." : !c.done ? c.text : against ? "Price broke the swing but the flow has turned against it: wait." : !active ? "Price has broken the swing, but the evidence does not qualify as a setup yet." : c.text;
    return { confirm: need, bias: dir ? biasOf(dir) : "NEUTRAL", dir: dir, state: confirmed ? "CONFIRMED" : active || developing ? "DEVELOPING" : "NO SETUP", action: confirmed ? consider(dir) : "WAIT", scoreLong: L, scoreShort: S, control: p.control, weakening: p.weakening, plan: plan,
      supporting: g1.list.filter(function (e) { return e.dir === dir; }).map(function (e) { return e.text; }), conflicting: g1.list.filter(function (e) { return dir && e.dir !== dir; }).map(function (e) { return e.text; }) };
  };
})(globalThis);
