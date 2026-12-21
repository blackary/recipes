/* ==========================================================================
   Blackwood Family Cookbook — Interactive Recipe & 1-Screen Cook Mode
   (assets/js/recipe-mode.js)
   ========================================================================== */

(function () {
  "use strict";

  const root = document.querySelector("[data-recipe-root]");
  if (!root) return;

  const recipeId = root.dataset.recipeId || window.location.pathname;
  const recipeTitle = root.dataset.recipeTitle || document.title;
  const STORAGE_KEY = "blackwood_recipe_state_v2_" + recipeId;
  const SCALE_OPTIONS = [0.5, 1, 2, 3, 4];

  const rows = Array.from(
    document.querySelectorAll("[data-recipe-ingredients] [data-raw-ingredient]")
  );
  const groups = rows.map(el => el.dataset.group);
  const useSteps = rows.map(el => Number(el.dataset.useStep));
  const rawIngredients = rows.map((el) => el.dataset.rawIngredient || el.textContent.trim());

  const rawSteps = Array.from(
    document.querySelectorAll("[data-recipe-instructions] [data-raw-step]")
  ).map((el) => el.dataset.rawStep || el.textContent.trim());
  const linked = rows.length > 0 && useSteps.every(step => Number.isInteger(step) && step > 0 && step <= rawSteps.length);

  // =========================================================================
  // PERSISTENCE & STATE
  // =========================================================================
  function loadSaved() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function persistState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          scale: state.scale,
          checked: state.checked,
          ingredientOrder: state.ingredientOrder,
          stepIdx: state.stepIdx,
          splitPercent: state.splitPercent,
          fontSize: state.fontSize
        })
      );
    } catch (e) {
      // Ignore private browsing or quota errors
    }
  }

  const saved = loadSaved();
  const savedScale = SCALE_OPTIONS.includes(Number(saved.scale)) ? Number(saved.scale) : 1;
  const state = {
    scale: savedScale,
    checked: saved.ingredientOrder === JSON.stringify(rawIngredients) ? saved.checked || {} : {},
    ingredientOrder: JSON.stringify(rawIngredients),
    stepIdx: Math.min(Math.max(saved.stepIdx || 0, 0), Math.max(0, rawSteps.length - 1)),
    ingFilter: linked ? "step" : "all", // 'all' | 'step'
    splitPercent: saved.splitPercent || 45,
    fontSize: saved.fontSize || "md",
    cookOpen: false,
    wakeLockActive: false,
    wakeLockSentinel: null,
    timers: []
  };

  let timerInterval = null;
  let toastTimeout = null;
  let audioContext = null;
  const timerAlarms = new Map();

  // =========================================================================
  // FRACTION-AWARE QUANTITY SCALING
  // =========================================================================
  const UNICODE_FRACS = {
    "¼": 0.25,
    "½": 0.5,
    "¾": 0.75,
    "⅓": 1 / 3,
    "⅔": 2 / 3,
    "⅛": 0.125,
    "⅜": 0.375,
    "⅝": 0.625,
    "⅞": 0.875
  };

  function formatQuantity(val) {
    if (!isFinite(val) || val <= 0) return "";
    const whole = Math.floor(val + 1e-9);
    const frac = val - whole;
    if (Math.abs(frac) < 1e-9) return String(whole);
    // Only use equivalent fractions. Never round a small measure to zero.
    for (let denominator = 2; denominator <= 64; denominator++) {
      const numerator = Math.round(frac * denominator);
      if (Math.abs(frac * denominator - numerator) > 1e-9) continue;
      const glyph = Object.keys(UNICODE_FRACS).find(key =>
        Math.abs(UNICODE_FRACS[key] - frac) < 1e-9);
      return (whole ? whole + " " : "") + (glyph || numerator + "/" + denominator);
    }
    return String(Number(val.toPrecision(12)));
  }

  function parseNumToken(str) {
    const s = str.trim();
    if (UNICODE_FRACS[s] !== undefined) return UNICODE_FRACS[s];
    if (/^\d+\/\d+$/.test(s)) {
      const parts = s.split("/").map(Number);
      return parts[1] ? parts[0] / parts[1] : NaN;
    }
    const mixUnicode = s.match(/^(\d+)\s*([¼½¾⅓⅔⅛⅜⅝⅞])$/);
    if (mixUnicode) return Number(mixUnicode[1]) + UNICODE_FRACS[mixUnicode[2]];
    const mixSlash = s.match(/^(\d+)\s+(\d+)\/(\d+)$/);
    if (mixSlash) return Number(mixSlash[1]) + Number(mixSlash[2]) / Number(mixSlash[3]);
    return Number(s);
  }

  function parseSpoonUnit(remainder) {
    const match = remainder.match(/^\s+(tsp|teaspoons?|tbsp|tablespoons?)(\b.*)$/i);
    if (!match) return null;
    const unit = match[1].toLowerCase();
    return {
      isTablespoon: unit === "tbsp" || unit.startsWith("tablespoon"),
      isLong: unit.startsWith("teaspoon") || unit.startsWith("tablespoon"),
      suffix: match[2]
    };
  }

  function spoonUnitLabel(useTablespoon, isLong, quantity, isRange) {
    if (!isLong) return useTablespoon ? "tbsp" : "tsp";
    const singular = !isRange && quantity <= 1 + 1e-6;
    if (useTablespoon) return singular ? "tablespoon" : "tablespoons";
    return singular ? "teaspoon" : "teaspoons";
  }

  function formatScaledSingle(value, remainder) {
    const spoon = parseSpoonUnit(remainder);
    if (!spoon) {
      const suffix = remainder.replace(/^ (cup|stick|egg|pound|ounce|lemon)s?\b/i,
        (_, unit) => " " + unit + (value > 1 ? "s" : ""));
      return formatQuantity(value) + suffix;
    }

    const teaspoons = value * (spoon.isTablespoon ? 3 : 1);
    const useTablespoon = teaspoons >= 3 - 1e-6;
    const converted = useTablespoon ? teaspoons / 3 : teaspoons;
    return formatQuantity(converted) + " " +
      spoonUnitLabel(useTablespoon, spoon.isLong, converted, false) + spoon.suffix;
  }

  function formatScaledRange(a, b, remainder) {
    const spoon = parseSpoonUnit(remainder);
    if (!spoon) return formatQuantity(a) + "–" + formatQuantity(b) + remainder;

    const multiplier = spoon.isTablespoon ? 3 : 1;
    const teaspoonsA = a * multiplier;
    const teaspoonsB = b * multiplier;
    const useTablespoon = Math.min(teaspoonsA, teaspoonsB) >= 3 - 1e-6;
    const convertedA = useTablespoon ? teaspoonsA / 3 : teaspoonsA;
    const convertedB = useTablespoon ? teaspoonsB / 3 : teaspoonsB;
    return formatQuantity(convertedA) + "–" + formatQuantity(convertedB) + " " +
      spoonUnitLabel(useTablespoon, spoon.isLong, convertedB, true) + spoon.suffix;
  }

  function scaleIngredient(text, scale) {
    text = text.trim().replace(/^Optional: (.+)$/, "$1 (optional)");
    // Scale alternate totals too, leaving package sizes and temperatures alone.
    if (scale !== 1) {
      text = text.replace(/(\(\(?(?:from (?:about )?|about |or |no more than )?| or |grind up up )(\d+ \d+\/\d+|\d+\/\d+|[¼½¾⅓⅔⅛⅜⅝⅞]|\d+)(?= *(?:g\b|ml\b|oz\b|cups?\b|tsp|tbsp|tablespoon|pound|lemon|whole cracker|\(7 |t\.))/gi,
        (_, prefix, n) => prefix + formatQuantity(parseNumToken(n) * scale));
      text = text.replace("(two 20-oz cans)", "(" + formatQuantity(2 * scale) + " × 20 oz)")
        .replace("(four 8-ounce blocks)", "(" + formatQuantity(4 * scale) + " × 8 oz)");
    }
    const quantityPattern = "(\\d+\\s+\\d+\\/\\d+|\\d+\\s*[¼½¾⅓⅔⅛⅜⅝⅞]|[¼½¾⅓⅔⅛⅜⅝⅞]|\\d+\\/\\d+|\\d+(?:\\.\\d+)?)";
    const rangeMatch = text.match(new RegExp("^" + quantityPattern + "\\s*(?:-|–|to)\\s*" + quantityPattern + "(\\s+.*)$", "i"));
    if (rangeMatch) {
      const a = parseNumToken(rangeMatch[1]) * scale;
      const b = parseNumToken(rangeMatch[2]) * scale;
      return formatScaledRange(a, b, rangeMatch[3]);
    }
    const leadMatch = text.match(
      /^(\d+\s+\d+\/\d+|\d+\s*[¼½¾⅓⅔⅛⅜⅝⅞]|[¼½¾⅓⅔⅛⅜⅝⅞]|\d+\/\d+|\d+(?:\.\d+)?)(\s+.*)$/
    );
    if (leadMatch) {
      const val = parseNumToken(leadMatch[1]);
      if (!isNaN(val)) return formatScaledSingle(val * scale, leadMatch[2]);
    }
    return text;
  }

  function scaleServings(text, scale) {
    if (!text || scale === 1) return text;
    const rangeMatch = text.match(/^(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)(.*)$/i);
    if (rangeMatch) {
      return formatQuantity(Number(rangeMatch[1]) * scale) + "–" +
        formatQuantity(Number(rangeMatch[2]) * scale) + rangeMatch[3];
    }
    const singleMatch = text.match(/^(\d+(?:\.\d+)?)(.*)$/);
    if (singleMatch) {
      return formatQuantity(Number(singleMatch[1]) * scale) + singleMatch[2];
    }
    return text;
  }

  // =========================================================================
  // SMART STEP-TO-INGREDIENT MATCHING
  // =========================================================================
  const STOP_WORDS = new Set([
    "cup", "cups", "tsp", "tbsp", "tbsps", "teaspoon", "teaspoons", "tablespoon", "tablespoons",
    "oz", "pkg", "can", "cans", "jar", "large", "small", "medium", "fresh", "chopped", "sliced",
    "shredded", "melted", "softened", "minced", "dried", "cooked", "unsweetened", "optional",
    "room", "temperature", "lightly", "beaten", "coarsely", "ground", "snipped", "rinsed",
    "drained", "cubed", "more", "desired", "about", "other", "all", "purpose", "unbleached",
    "unsifted", "not", "strong", "granulated", "coarse", "lukewarm", "refrigerated", "sweet",
    "yellow", "green", "red", "white", "brown", "black", "sea", "kosher", "pure", "or", "and",
    "of", "to", "for", "the", "a", "an", "in", "with", "if", "any", "add", "serve", "packets",
    "substitute", "unsalted", "salted", "cold", "warm", "hot"
  ]);

  const ALIAS_RULES = [
    { ing: /mayonnaise/i, step: /\bmayo(nnaise)?\b/i },
    { ing: /crescent rolls/i, step: /\bcrescent\s+(dough|rolls?)\b/i },
    { ing: /walnuts|pecans|almonds/i, step: /\b(walnuts?|pecans?|almonds?|nuts?)\b/i },
    { ing: /cheese/i, step: /\bcheese\b/i },
    { ing: /milk/i, step: /\b(nut\s+milk|buttermilk|milk)\b/i },
    { ing: /apple cider vinegar|lemon juice/i, step: /\b(acv|vinegar|lemon\s+juice)\b/i },
    { ing: /oil|butter/i, step: /\b(butter\/oil|melted\s+butter|butter|oil)\b/i },
    { ing: /sugar|maple syrup|honey/i, step: /\b(sugar|syrup|honey)\b/i },
    { ing: /graham cracker crumbs/i, step: /\b(crumbs?|crust)\b/i },
    { ing: /cumin|pepper|cayenne|cinnamon|nutmeg|herbes/i, step: /\b(spices?|seasonings?|cumin|pepper|cayenne|cinnamon)\b/i },
    { ing: /.+/i, step: /\ball\s+(remaining\s+)?ingredients\b/i }
  ];

  function getMatchingIngredientIndices(stepText) {
    const matches = new Set();
    if (!stepText) return matches;
    const sLower = stepText.toLowerCase();

    rawIngredients.forEach((ing, idx) => {
      for (const rule of ALIAS_RULES) {
        if (rule.ing.test(ing) && rule.step.test(sLower)) {
          matches.add(idx);
          return;
        }
      }
      const cleaned = ing
        .toLowerCase()
        .replace(/\([^)]*\)/g, " ")
        .replace(/[^a-z\s]/g, " ");
      const words = cleaned.split(/\s+/).filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
      for (const w of words) {
        const stem = w.endsWith("s") && w.length > 4 ? w.slice(0, -1) : w;
        if (new RegExp("\\b" + stem + "s?\\b", "i").test(sLower)) {
          matches.add(idx);
          return;
        }
      }
    });
    return matches;
  }

  // =========================================================================
  // AUTO-DETECTED TIMERS + KITCHEN CHIME
  // =========================================================================
  function extractTimers(stepText) {
    const timers = [];
    const seen = new Set();
    const re = /(\d+(?:\.\d+)?)(?:\s*(?:-|to|–)\s*(\d+(?:\.\d+)?))?\s*(hours?|hrs?|minutes?|mins?)/gi;
    let m;
    while ((m = re.exec(stepText)) !== null) {
      const low = parseFloat(m[1]);
      const high = m[2] ? parseFloat(m[2]) : null;
      const isHour = m[3].toLowerCase().startsWith("h");
      const seconds = Math.round(low * (isHour ? 3600 : 60));
      if (seconds < 30) continue;
      const label = high
        ? low + "–" + high + " " + (isHour ? "hr" : "min")
        : low + " " + (isHour ? "hr" : "min");
      const key = seconds + "-" + label;
      if (!seen.has(key)) {
        seen.add(key);
        timers.push({ label, seconds });
      }
    }
    return timers;
  }

  function formatClock(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? h + ":" + pad(m) + ":" + pad(r) : pad(m) + ":" + pad(r);
  }

  function playTone(ctx, frequency, start, duration, volume, type) {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = type;
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.001, start);
    gain.gain.exponentialRampToValueAtTime(volume, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.addEventListener("ended", () => {
      oscillator.disconnect();
      gain.disconnect();
    }, { once: true });
    oscillator.start(start);
    oscillator.stop(start + duration);
    return oscillator;
  }

  async function unlockTimerAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioContext || audioContext.state === "closed") {
        audioContext = new AudioCtx();
        audioContext.addEventListener("statechange", playPendingTimerAlarms);
      }
      if (audioContext.state !== "running") await audioContext.resume();
      if (audioContext.state === "running") {
        playTone(audioContext, 660, audioContext.currentTime, 0.18, 0.16, "sine");
      }
    } catch (e) {
      // Keep the timer and visual alerts available if audio is blocked.
    }
  }

  function clearTimerAlarm(timerId) {
    const alarm = timerAlarms.get(timerId);
    if (!alarm) return;
    timerAlarms.delete(timerId);
    alarm.forEach((tone) => tone.stop());
  }

  function playPendingTimerAlarms() {
    const ctx = audioContext;
    if (!ctx || ctx.state !== "running") return;
    for (const [id, tones] of timerAlarms) {
      if (tones.length) continue;
      const start = ctx.currentTime + 0.03;
      [0, 1.3, 2.6, 3.9].forEach((offset) => {
        [784, 1047, 784].forEach((frequency, index) => {
          tones.push(playTone(ctx, frequency, start + offset + index * 0.23, 0.21, 0.55, "triangle"));
        });
      });
      tones[tones.length - 1].addEventListener("ended", () => {
        if (timerAlarms.get(id) === tones) timerAlarms.delete(id);
      }, { once: true });
    }
  }

  function playTimerAlarm(timerId) {
    timerAlarms.set(timerId, []);
    playPendingTimerAlarms();
    if (audioContext && audioContext.state !== "running") {
      audioContext.resume().catch(() => {});
    }
    if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 600]);
  }

  function showToast(msg, duration) {
    const el = document.getElementById("app-toast");
    if (!el) return;
    const visibleFor = duration || 2400;
    el.textContent = msg;
    el.classList.toggle("is-alarm", visibleFor > 5000);
    el.hidden = false;
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
      el.hidden = true;
      el.classList.remove("is-alarm");
    }, visibleFor);
  }

  function refreshTimers() {
    const now = Date.now();
    let changed = false;
    state.timers.forEach((timer) => {
      if (!timer.running) return;
      const remaining = Math.max(0, Math.ceil((timer.endsAt - now) / 1000));
      if (remaining === timer.remainingSec) return;
      changed = true;
      timer.remainingSec = remaining;
      if (timer.remainingSec === 0) {
        timer.running = false;
        timer.done = true;
        playTimerAlarm(timer.id);
        showToast("⏰ Timer finished: " + timer.label + "!", 8000);
      }
    });
    ensureTimerLoop();
    if (changed) renderTimers();
  }

  function ensureTimerLoop() {
    const running = state.timers.some((timer) => timer.running);
    if (running && timerInterval === null) {
      timerInterval = setInterval(refreshTimers, 250);
    } else if (!running && timerInterval !== null) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function resumeTimer(timer) {
    unlockTimerAudio();
    timer.endsAt = Date.now() + timer.remainingSec * 1000;
    timer.running = true;
  }

  function startTimer(label, seconds) {
    let timer = state.timers.find((entry) => entry.label === label && !entry.done);
    if (timer?.running) return;
    if (timer) {
      showToast("Resumed " + label + " timer");
    } else {
      timer = {
        id: "t_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        label,
        totalSec: seconds,
        remainingSec: seconds,
        running: false,
        done: false
      };
      state.timers.push(timer);
      showToast("Started " + label + " timer");
    }
    resumeTimer(timer);
    ensureTimerLoop();
    renderTimers();
  }

  function renderTimers() {
    const strips = document.querySelectorAll("[data-timers-strip], [data-cook-timers-strip]");
    strips.forEach((strip) => {
      if (state.timers.length === 0) {
        strip.hidden = true;
        strip.innerHTML = "";
        return;
      }
      strip.hidden = false;
      strip.innerHTML = "";
      state.timers.forEach((t) => {
        const pill = document.createElement("div");
        pill.className = "timer-pill" + (t.done ? " is-done" : "");

        const clock = document.createElement("span");
        clock.className = "timer-clock";
        clock.textContent = "⏱ " + (t.done ? "DONE" : formatClock(t.remainingSec));

        const lbl = document.createElement("span");
        lbl.className = "timer-pill-label";
        lbl.textContent = "(" + t.label + ")";

        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "timer-pill-btn";
        toggleBtn.textContent = t.done ? "↻" : t.running ? "❚❚" : "▶";
        toggleBtn.addEventListener("click", () => {
          if (t.done) {
            clearTimerAlarm(t.id);
            t.remainingSec = t.totalSec;
            t.done = false;
          }
          if (t.running) {
            t.remainingSec = Math.max(1, Math.ceil((t.endsAt - Date.now()) / 1000));
            t.running = false;
          } else {
            resumeTimer(t);
          }
          ensureTimerLoop();
          renderTimers();
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "timer-pill-btn";
        delBtn.textContent = t.done ? "Dismiss" : "×";
        delBtn.setAttribute("aria-label", t.done ? "Dismiss finished timer" : "Delete timer");
        delBtn.addEventListener("click", () => {
          clearTimerAlarm(t.id);
          state.timers = state.timers.filter((x) => x.id !== t.id);
          ensureTimerLoop();
          renderTimers();
        });

        pill.append(clock, lbl, toggleBtn, delBtn);
        strip.appendChild(pill);
      });
    });
  }

  // =========================================================================
  // SCREEN WAKE LOCK
  // =========================================================================
  async function setWakeLock(wantActive) {
    if (!wantActive) {
      if (state.wakeLockSentinel) {
        try {
          await state.wakeLockSentinel.release();
        } catch (e) {}
        state.wakeLockSentinel = null;
      }
      state.wakeLockActive = false;
      updateWakeLockButton();
      return;
    }

    if ("wakeLock" in navigator && document.visibilityState === "visible") {
      try {
        state.wakeLockSentinel = await navigator.wakeLock.request("screen");
        state.wakeLockSentinel.addEventListener("release", () => {
          state.wakeLockSentinel = null;
          state.wakeLockActive = false;
          updateWakeLockButton();
        });
        state.wakeLockActive = true;
        updateWakeLockButton();
        return;
      } catch (e) {
        // Denied or unavailable
      }
    }
    state.wakeLockActive = false;
    updateWakeLockButton();
  }

  function updateWakeLockButton() {
    const btn = document.querySelector("[data-wake-lock]");
    if (!btn) return;
    btn.classList.toggle("is-awake", state.wakeLockActive);
    btn.setAttribute("aria-pressed", String(state.wakeLockActive));
    btn.textContent = state.wakeLockActive ? "☀ On" : "☀";
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (state.timers.some((timer) => timer.running)) refreshTimers();
    if (audioContext && audioContext.state !== "running" && timerAlarms.size) {
      audioContext.resume().catch(() => {});
    }
    if (state.cookOpen && !state.wakeLockSentinel) setWakeLock(true);
  });

  // =========================================================================
  // RENDER DETAIL VIEW + COOK MODE
  // =========================================================================
  function renderDetailView() {
    if (linked) {
      document.querySelectorAll("[data-raw-step]").forEach((step, index) => {
        const body = step.querySelector(".detail-step-body");
        let summary = body.querySelector(".step-ingredients");
        if (!summary) {
          summary = document.createElement("div");
          summary.className = "step-ingredients";
          body.prepend(summary);
        }
        summary.replaceChildren();
        let lastGroup;
        useSteps.forEach((number, i) => {
          if (number !== index + 1) return;
          if (groups[i] && groups[i] !== lastGroup) {
            lastGroup = groups[i];
            const label = document.createElement("strong");
            label.textContent = lastGroup;
            summary.appendChild(label);
          }
          const line = document.createElement("div");
          line.textContent = scaleIngredient(rawIngredients[i], state.scale);
          summary.appendChild(line);
        });
      });
    }
    // Scale buttons
    document.querySelectorAll("[data-set-scale]").forEach((btn) => {
      btn.classList.toggle("is-active", parseFloat(btn.dataset.setScale) === state.scale);
    });

    const servingsEl = document.querySelector("[data-scaled-servings]");
    if (servingsEl) {
      servingsEl.textContent = "Serves " + scaleServings(servingsEl.dataset.rawServings || "", state.scale);
    }

    // Ingredients check state + scaled text
    let checkedCount = 0;
    document.querySelectorAll("[data-recipe-ingredients] [data-toggle-ing]").forEach((btn) => {
      const idx = parseInt(btn.dataset.toggleIng, 10);
      const isChecked = Boolean(state.checked[idx]);
      if (isChecked) checkedCount += 1;
      btn.classList.toggle("is-checked", isChecked);
      const textEl = btn.querySelector(".ing-text");
      if (textEl && rawIngredients[idx] !== undefined) {
        textEl.textContent = scaleIngredient(rawIngredients[idx], state.scale);
      }
    });

    const progressEl = document.querySelector("[data-ing-progress]");
    if (progressEl) {
      progressEl.textContent = checkedCount + "/" + rawIngredients.length + " prepped";
      progressEl.classList.toggle("is-done", rawIngredients.length > 0 && checkedCount === rawIngredients.length);
    }
    const resetBtn = document.querySelector("[data-reset-checks]");
    if (resetBtn) resetBtn.hidden = checkedCount === 0;
  }

  function hydrateDetailStepTimers() {
    document.querySelectorAll("[data-recipe-instructions] [data-raw-step]").forEach((li) => {
      const container = li.querySelector("[data-step-timers]");
      if (!container) return;
      const timers = extractTimers(li.dataset.rawStep || "");
      container.innerHTML = "";
      timers.forEach((tm) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "timer-chip-btn";
        btn.textContent = "⏱ " + tm.label;
        btn.addEventListener("click", () => startTimer(tm.label, tm.seconds));
        container.appendChild(btn);
      });
    });
  }

  function renderCookMode() {
    const cookEl = document.querySelector("[data-cook-mode]");
    if (!cookEl || !state.cookOpen) return;

    const total = rawSteps.length;
    const stepText = rawSteps[state.stepIdx] || "";
    const matched = linked
      ? new Set(useSteps.flatMap((step, i) => step === state.stepIdx + 1 ? [i] : []))
      : getMatchingIngredientIndices(stepText);

    // Top bar scale button
    const scaleBtn = cookEl.querySelector("[data-cook-scale]");
    if (scaleBtn) {
      scaleBtn.textContent = state.scale === 0.5 ? "½×" : state.scale + "×";
      scaleBtn.classList.toggle("is-scaled", state.scale !== 1);
    }

    // Split pane ratio
    const topPane = cookEl.querySelector("[data-cook-top-pane]");
    if (topPane) topPane.style.flex = "0 0 " + state.splitPercent + "%";
    cookEl.querySelectorAll("[data-snap-split]").forEach((btn) => {
      const target = parseInt(btn.dataset.snapSplit, 10);
      const isActive =
        (target === 62 && state.splitPercent >= 56) ||
        (target === 45 && state.splitPercent > 34 && state.splitPercent < 56) ||
        (target === 26 && state.splitPercent <= 34);
      btn.classList.toggle("is-active", isActive);
    });

    // Ingredients count + filter buttons
    const checkedCount = rawIngredients.filter((_, i) => Boolean(state.checked[i])).length;
    const countBadge = cookEl.querySelector("[data-cook-ing-count]");
    if (countBadge) countBadge.textContent = checkedCount + "/" + rawIngredients.length;

    const stepFilterBtn = cookEl.querySelector("[data-ing-step-label]");
    if (stepFilterBtn) stepFilterBtn.textContent = "This Step (" + matched.size + ")";

    cookEl.querySelectorAll("[data-ing-filter]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.ingFilter === state.ingFilter);
    });

    // Ingredients list
    const ingContainer = cookEl.querySelector("[data-cook-ingredients]");
    if (ingContainer) {
      const view = state.stepIdx + "-" + state.ingFilter;
      const scroll = ingContainer.dataset.view === view ? ingContainer.scrollTop : 0;
      ingContainer.dataset.view = view;
      ingContainer.innerHTML = "";
      const items = rawIngredients
        .map((raw, idx) => ({
          idx,
          text: scaleIngredient(raw, state.scale),
          checked: Boolean(state.checked[idx]),
          inStep: matched.has(idx)
        }))
        .filter((it) => state.ingFilter === "all" || it.inStep);

      if (items.length === 0) {
        const empty = document.createElement("div");
        empty.className = "cook-ing-empty";
        empty.innerHTML = "<div>No new ingredients listed for step " + (state.stepIdx + 1) + ".</div>";
        const showAllBtn = document.createElement("button");
        showAllBtn.type = "button";
        showAllBtn.textContent = "Show all " + rawIngredients.length + " ingredients";
        showAllBtn.addEventListener("click", () => {
          state.ingFilter = "all";
          renderCookMode();
        });
        empty.appendChild(showAllBtn);
        ingContainer.appendChild(empty);
      } else {
        const list = document.createElement("div");
        list.className = "cook-ing-list";
        let lastGroup;
        items.forEach((it) => {
          if (groups[it.idx] && groups[it.idx] !== lastGroup) {
            lastGroup = groups[it.idx];
            const heading = document.createElement("h3");
            heading.className = "ingredient-group";
            heading.textContent = lastGroup;
            list.appendChild(heading);
          }
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className =
            "cook-ing-item" +
            (it.checked ? " is-checked" : "") +
            (!it.checked && it.inStep ? " is-in-step" : "");

          const box = document.createElement("span");
          box.className = "ing-checkbox";
          if (it.checked) {
            box.style.background = "var(--sage)";
            box.style.borderColor = "var(--sage)";
            box.textContent = "✓";
          } else if (it.inStep) {
            box.style.borderColor = "var(--accent)";
          }

          const txt = document.createElement("span");
          txt.className = "cook-ing-text";
          txt.textContent = it.text;

          btn.append(box, txt);

          if (it.inStep && !it.checked) {
            const tag = document.createElement("span");
            tag.className = "cook-step-tag";
            tag.textContent = "Step " + (state.stepIdx + 1);
            btn.appendChild(tag);
          }

          btn.addEventListener("click", () => {
            state.checked[it.idx] = !state.checked[it.idx];
            persistState();
            renderDetailView();
            renderCookMode();
          });

          list.appendChild(btn);
        });
        ingContainer.appendChild(list);
        ingContainer.scrollTop = scroll;
      }
    }

    // Progress bar segments
    const progBar = cookEl.querySelector("[data-cook-progress]");
    if (progBar) {
      progBar.innerHTML = "";
      rawSteps.forEach((_, i) => {
        const seg = document.createElement("button");
        seg.type = "button";
        seg.className =
          "cook-progress-seg" +
          (i === state.stepIdx ? " is-current" : i < state.stepIdx ? " is-done" : "");
        seg.setAttribute("aria-label", "Go to step " + (i + 1));
        seg.addEventListener("click", () => {
          state.stepIdx = i;
          persistState();
          renderCookMode();
        });
        progBar.appendChild(seg);
      });
    }

    // Step label, font size, and text
    const stepLabel = cookEl.querySelector("[data-cook-step-label]");
    if (stepLabel) {
      stepLabel.textContent = "Step " + (state.stepIdx + 1) + " of " + total;
    }

    cookEl.querySelectorAll("[data-font-size]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.fontSize === state.fontSize);
    });

    const stepTextEl = cookEl.querySelector("[data-cook-step-text]");
    if (stepTextEl) {
      stepTextEl.textContent = stepText;
      stepTextEl.className = "cook-step-text font-" + state.fontSize;
    }

    // Inline step timer chips
    const stepTimersEl = cookEl.querySelector("[data-cook-step-timers]");
    if (stepTimersEl) {
      stepTimersEl.innerHTML = "";
      extractTimers(stepText).forEach((tm) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "timer-chip-btn";
        btn.textContent = "⏱ Start " + tm.label + " timer";
        btn.addEventListener("click", () => startTimer(tm.label, tm.seconds));
        stepTimersEl.appendChild(btn);
      });
    }

    // Prev / Next footer buttons
    const prevBtn = cookEl.querySelector("[data-prev-step]");
    if (prevBtn) prevBtn.disabled = state.stepIdx <= 0;

    const nextBtn = cookEl.querySelector("[data-next-step]");
    if (nextBtn) {
      const isFinal = state.stepIdx >= total - 1;
      nextBtn.textContent = isFinal ? "✓ Done Cooking" : "Next Step →";
      nextBtn.classList.toggle("is-final", isFinal);
    }
  }

  function renderStepsDrawer() {
    const list = document.querySelector("[data-steps-drawer-list]");
    if (!list) return;
    list.innerHTML = "";
    rawSteps.forEach((st, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "drawer-step-btn" +
        (idx === state.stepIdx ? " is-current" : idx < state.stepIdx ? " is-done" : "");

      const badge = document.createElement("span");
      badge.className = "drawer-step-badge";
      badge.textContent = idx < state.stepIdx ? "✓" : String(idx + 1);

      const text = document.createElement("span");
      text.textContent = st;

      btn.append(badge, text);
      btn.addEventListener("click", () => {
        state.stepIdx = idx;
        persistState();
        closeStepsDrawer();
        renderCookMode();
      });
      list.appendChild(btn);
    });
  }

  function openStepsDrawer() {
    const drawer = document.querySelector("[data-steps-drawer]");
    if (!drawer) return;
    renderStepsDrawer();
    drawer.hidden = false;
  }

  function closeStepsDrawer() {
    const drawer = document.querySelector("[data-steps-drawer]");
    if (drawer) drawer.hidden = true;
  }

  function openCookMode() {
    const cookEl = document.querySelector("[data-cook-mode]");
    if (!cookEl) return;
    state.cookOpen = true;
    cookEl.hidden = false;
    document.body.classList.add("cook-mode-open");
    setWakeLock(true);
    renderCookMode();
    renderTimers();
  }

  function closeCookMode() {
    const cookEl = document.querySelector("[data-cook-mode]");
    if (!cookEl) return;
    state.cookOpen = false;
    cookEl.hidden = true;
    document.body.classList.remove("cook-mode-open");
    closeStepsDrawer();
    setWakeLock(false);
  }

  function stepBy(delta) {
    const next = Math.min(Math.max(state.stepIdx + delta, 0), rawSteps.length - 1);
    if (next !== state.stepIdx) {
      state.stepIdx = next;
      persistState();
      renderCookMode();
    }
  }

  // =========================================================================
  // EVENT BINDINGS
  // =========================================================================
  document.querySelectorAll("[data-set-scale]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.scale = parseFloat(btn.dataset.setScale) || 1;
      persistState();
      renderDetailView();
      renderCookMode();
    });
  });

  document.querySelectorAll("[data-recipe-ingredients] [data-toggle-ing]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = parseInt(btn.dataset.toggleIng, 10);
      state.checked[idx] = !state.checked[idx];
      persistState();
      renderDetailView();
      renderCookMode();
    });
  });

  const resetBtn = document.querySelector("[data-reset-checks]");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      state.checked = {};
      persistState();
      renderDetailView();
      renderCookMode();
    });
  }

  document.querySelectorAll("[data-start-cooking]").forEach((btn) => {
    btn.addEventListener("click", openCookMode);
  });

  const closeBtn = document.querySelector("[data-cook-close]");
  if (closeBtn) closeBtn.addEventListener("click", closeCookMode);

  const cookScaleBtn = document.querySelector("[data-cook-scale]");
  if (cookScaleBtn) {
    cookScaleBtn.addEventListener("click", () => {
      const currentIndex = SCALE_OPTIONS.indexOf(state.scale);
      state.scale = SCALE_OPTIONS[(currentIndex + 1) % SCALE_OPTIONS.length];
      persistState();
      showToast("Scaled to " + (state.scale === 0.5 ? "½×" : state.scale + "×"));
      renderDetailView();
      renderCookMode();
    });
  }

  const wakeBtn = document.querySelector("[data-wake-lock]");
  if (wakeBtn) {
    wakeBtn.addEventListener("click", async () => {
      if (state.wakeLockActive) {
        await setWakeLock(false);
        showToast("Screen sleep restored");
      } else {
        await setWakeLock(true);
        showToast(state.wakeLockActive ? "Screen kept awake" : "Wake Lock not supported on this browser");
      }
    });
  }

  document.querySelectorAll("[data-ing-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.ingFilter = btn.dataset.ingFilter || "all";
      renderCookMode();
    });
  });

  document.querySelectorAll("[data-snap-split]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.splitPercent = parseInt(btn.dataset.snapSplit, 10) || 45;
      persistState();
      renderCookMode();
    });
  });

  document.querySelectorAll("[data-font-size]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.fontSize = btn.dataset.fontSize || "md";
      persistState();
      renderCookMode();
    });
  });

  const prevBtn = document.querySelector("[data-prev-step]");
  if (prevBtn) prevBtn.addEventListener("click", () => stepBy(-1));

  const nextBtn = document.querySelector("[data-next-step]");
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      if (state.stepIdx >= rawSteps.length - 1) {
        playChime();
        showToast("Finished " + recipeTitle + "!");
        state.stepIdx = 0;
        persistState();
        closeCookMode();
      } else {
        stepBy(1);
      }
    });
  }

  const openDrawerBtn = document.querySelector("[data-open-steps-drawer]");
  if (openDrawerBtn) openDrawerBtn.addEventListener("click", openStepsDrawer);

  const closeDrawerBtn = document.querySelector("[data-close-steps-drawer]");
  if (closeDrawerBtn) closeDrawerBtn.addEventListener("click", closeStepsDrawer);

  const drawerBackdrop = document.querySelector("[data-steps-drawer]");
  if (drawerBackdrop) {
    drawerBackdrop.addEventListener("click", (e) => {
      if (e.target === drawerBackdrop) closeStepsDrawer();
    });
  }

  // Draggable Split Handle (Touch + Mouse)
  const handle = document.querySelector("[data-split-handle]");
  const splitContainer = document.querySelector("[data-cook-split]");
  const topPane = document.querySelector("[data-cook-top-pane]");
  if (handle && splitContainer && topPane) {
    let dragging = false;
    handle.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      dragging = true;
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const rect = splitContainer.getBoundingClientRect();
      if (rect.height <= 0) return;
      const pct = ((e.clientY - rect.top) / rect.height) * 100;
      state.splitPercent = Math.round(Math.min(72, Math.max(22, pct)));
      topPane.style.flex = "0 0 " + state.splitPercent + "%";
    });
    const finishDrag = () => {
      if (dragging) {
        dragging = false;
        persistState();
        renderCookMode();
      }
    };
    handle.addEventListener("pointerup", finishDrag);
    handle.addEventListener("pointercancel", finishDrag);
  }

  // Swipe Left/Right on Step Card
  const stepCard = document.querySelector("[data-cook-step-card]");
  if (stepCard) {
    let startX = null;
    let startY = null;
    stepCard.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length !== 1) return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
      },
      { passive: true }
    );
    stepCard.addEventListener(
      "touchend",
      (e) => {
        if (startX === null || e.changedTouches.length !== 1) return;
        const dx = e.changedTouches[0].clientX - startX;
        const dy = e.changedTouches[0].clientY - startY;
        startX = null;
        startY = null;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          stepBy(dx < 0 ? 1 : -1);
        }
      },
      { passive: true }
    );
  }

  // Keyboard shortcuts when Cook Mode is open
  window.addEventListener("keydown", (e) => {
    if (!state.cookOpen) return;
    if (e.key === "Escape") {
      const drawer = document.querySelector("[data-steps-drawer]");
      if (drawer && !drawer.hidden) closeStepsDrawer();
      else closeCookMode();
    } else if (e.key === "ArrowRight") {
      stepBy(1);
    } else if (e.key === "ArrowLeft") {
      stepBy(-1);
    }
  });

  // Initial hydrate
  hydrateDetailStepTimers();
  renderDetailView();

  // Auto-open Cook Mode if navigated with ?cook=1
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("cook") === "1") {
      openCookMode();
    }
  } catch (e) {}
})();
