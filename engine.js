/**
 * Calculation engine. Every number the tracker shows is worked out here.
 *
 * This is plain JavaScript with no Apps Script services, so the same code runs on the
 * server (for the Report tabs) and in the browser (Index.html injects this function's
 * source). Usage: const model = TrackerEngine().compute(data, { today: '2026-10-29' }).
 *
 * `data` is what getAppData() returns under .data:
 *   { settings: { general, people, funds, allocations, categories, taxYears, brackets, withholding },
 *     income: [...], expenses: [...], adjustments: [...], wallets: [...], walletChecks: [...], walletTransfers: [...], bills: [...] }
 */
function TrackerEngine() {
  'use strict';

  const RESIDENT = 'Resident';
  const FOREIGN = 'Foreign resident';
  const WHM = 'Working holiday maker';
  const ALL = 'All';
  const SHARED = 'Shared';

  // Wallet transfer fees are saved as expenses in this category, which is always there.
  const FEE_CATEGORY = 'Transfer fee';

  // Kinds of real-money account. debt: the balance is what's owed, so it counts against the total.
  const WALLET_TYPES = {
    bank: { emoji: '🏦', label: 'Bank account', hint: 'Savings or everyday account' },
    ewallet: { emoji: '📱', label: 'E-wallet', hint: 'Touch ’n Go, GrabPay, PayPal, Wise' },
    cash: { emoji: '💵', label: 'Cash', hint: 'Money in your purse' },
    savings: { emoji: '🐷', label: 'Savings & investments', hint: 'Term deposit, ASB, EPF, shares' },
    prepaid: { emoji: '🎫', label: 'Prepaid card', hint: 'Opal, Touch ’n Go card, gift cards' },
    card: { emoji: '💳', label: 'Credit card', hint: 'Shows how much you owe', debt: true },
    paylater: { emoji: '🧾', label: 'PayLater', hint: 'Afterpay, Atome, SPayLater', debt: true },
    lent: { emoji: '🤝', label: 'Money lent', hint: 'Someone owes you' },
    borrowed: { emoji: '🙏', label: 'Money borrowed', hint: 'You owe someone', debt: true },
  };

  // ---------- value helpers ----------

  const isBlank = v => v === '' || v === null || v === undefined;
  /**
   * Income or interest paid straight into a Wallet account (e.g. a Malaysian bank) instead of a fund:
   * it still counts as income (and for tax), but no fund gets it. `aud` is the AUD amount it counts as;
   * `myr` is the ringgit typed in, if it was typed in MYR.
   */
  const walletPart = (r, aud) => {
    const walletId = String(r.walletId || '').trim();
    if (!walletId) return null;
    const myr = String(r.currency || '').trim() === 'MYR' && num(r.fxAmount) ? round2(num(r.fxAmount)) : null;
    return { walletId, walletName: String(r.walletName || '').trim(), aud, myr, fxRate: myr !== null ? num(r.fxRate) : '', at: num(r.at) };
  };

  function num(v) {
    if (isBlank(v)) return 0;
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    const n = Number(String(v).replace(/[$,\s]/g, ''));
    return isFinite(n) ? n : 0;
  }

  /** Accepts 0.25, 25 or "25%" and returns 0.25. */
  function pct(v) {
    if (typeof v === 'string' && v.indexOf('%') >= 0) return num(v.replace('%', '')) / 100;
    const n = num(v);
    return n > 1 ? n / 100 : n;
  }

  /**
   * Funds that moved to another bank account: records dated before `before` stay in the old account, so
   * money already saved there stays there and only new pay goes to the fund's account in Settings.
   * Emergency Fund: GoalSaver from 25 Nov 2026 (it was in Self Saving).
   */
  const ACCOUNT_MOVES = { 'Emergency Fund': [{ before: '2026-11-25', account: 'Self Saving' }] };

  /**
   * Funds that can also be kept in another fund's bank account. Savings money can sit in GoalSaver
   * (wherever Emergency Fund is) next to the Emergency money. Pay doesn't change: the Savings share of
   * each pay still goes to Savings' own account (Self Saving); you move it across with a transfer.
   */
  const ALSO_HELD_WITH = { 'Savings': 'Emergency Fund' };

  /**
   * Monthly plan: from `from`, a person's pay lands in the Everyday Account and on payday everything goes out of it
   * (App.html payMoves, Push.gs pushPlanPayText_), so the Living share waits in `payAccount` (Self Saving) instead of
   * being spent from the Everyday Account straight away. The budget % still splits every pay into the funds:
   * - on every payday, the Emergency Fund and Visa 485 shares go to GoalSaver and Visa GoalSaver (PLAN_WEEKLY_FUNDS),
   *   and the rest of the pay to Self Saving;
   * - on the month's last payday, the month's shares for the other accounts (Shared Saving: Tuition + GPGZ) also come
   *   out of that pay (less is left for Self Saving), recorded with a $0 MONTH_MOVE_NOTE entry;
   * - on the 1st, the Everyday Account is topped up to last month's Living Expenses share (whatever is left from last
   *   month stays there, so only what was spent goes back; the unspent part is kept in Self Saving as Savings).
   * So the everyday budget for a month is last month's Living Expenses share, not this month's.
   * Each person's pay is split by their own budget % (Allocations), so YC keeps YC's split.
   */
  // YC: only $300 of the budget goes into the Everyday Account at the top-up; the rest waits in Self Saving until
  // the account is down to $100, when the app asks to move it. Unspent budget (moved or not) becomes Savings next month.
  const MONTHLY_PLAN = {
    ZR: { from: '2026-12-08', payAccount: 'Self Saving' },
    YC: { from: '2026-12-08', payAccount: 'Self Saving', firstMove: 300, lowAt: 100 },
  };
  const planOf = person => MONTHLY_PLAN[person] || null;
  /** A pay (wages) that is on the monthly plan. */
  const onPlan = r => !!(r && r.isPay && planOf(r.person) && r.date >= planOf(r.person).from);
  const TOP_UP_NOTE = 'Everyday top-up';
  /** On the plan, these funds' shares still go to their own accounts (GoalSaver, Visa GoalSaver) on every payday. */
  const PLAN_WEEKLY_FUNDS = ['Emergency Fund', 'Visa 485'];
  /** A $0 adjustment with this note (and the month, e.g. "December 2026") says the month's other shares were moved. */
  const MONTH_MOVE_NOTE = 'Monthly savings transfer';
  /**
   * Budget kept in Self Saving (firstMove): a top-up entry's note says "keeps $160.80 in Self Saving", and moving it
   * later is a $0 entry noted "… moved $160.80 from Self Saving (rest of the budget)".
   */
  const keptBy = r => { const x = /keeps \$([\d,]+\.\d{2}) in/.exec(String(r.note || '')); return x ? Number(x[1].replace(/,/g, '')) : 0; };
  const restBy = r => { const x = /moved \$([\d,]+\.\d{2}) from [^(]*\(rest of the budget\)/.exec(String(r.note || '')); return x ? Number(x[1].replace(/,/g, '')) : 0; };
  /** The plan's first month ('yyyy-mm'): from then on, a month's everyday budget is last month's Living share. */
  const planMonth = person => (planOf(person) ? planOf(person).from.slice(0, 7) : '');

  /**
   * A fund kept outside its own account: the account goes at the end of the adjustment's note, as
   * "[from GoalSaver]" / "[to GoalSaver]" (the sheet only takes real fund names in From / To fund, and
   * has no account column). No tag means the fund's own account. The app shows the note without them.
   */
  const ACCOUNT_TAG = /\s*\[(from|to) ([^\]]+)\]/g;
  function accountTags(note) {
    const out = { note: String(note || ''), from: '', to: '' };
    out.note = out.note.replace(ACCOUNT_TAG, (m, side, a) => { out[side] = a.trim(); return ''; }).trim();
    return out;
  }
  const tagNote = (note, from, to) => [accountTags(note).note, from ? '[from ' + from + ']' : '', to ? '[to ' + to + ']' : ''].filter(Boolean).join(' ');

  /** Older entries made in the app for a short while said "Savings@GoalSaver" in the fund itself. */
  function fundRef(v) {
    const s = String(v || '').trim();
    const i = s.lastIndexOf('@');
    return i < 0 ? { fund: s, account: '' } : { fund: s.slice(0, i).trim(), account: s.slice(i + 1).trim() };
  }

  /** A bank account both of you own (Shared Saving, or any account with "Shared" in its name). */
  const jointAccount = name => /shared/i.test(String(name || ''));

  /**
   * The one fund a bank account's interest goes into (it isn't split by the budget %): Savings for a
   * personal account, Tuition Fund for a joint one, or the account's first fund if that one isn't there.
   * `funds` is [{ name, account }].
   */
  function interestFundIn(account, funds) {
    const inAccount = (funds || []).filter(f => f.account === account).map(f => f.name);
    const want = jointAccount(account) ? 'Tuition Fund' : 'Savings';
    return inAccount.indexOf(want) >= 0 ? want : inAccount[0] || '';
  }

  const yes = v => v === true || /^(y|yes|true)$/i.test(String(v).trim());

  /** Round to cents, halves away from zero. */
  const round2 = n => Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-7) / 100;

  const sum = list => list.reduce((s, x) => s + x, 0);
  const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

  // ---------- date helpers (dates are 'yyyy-mm-dd' strings) ----------

  const pad = n => (n < 10 ? '0' : '') + n;
  const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  const toUTC = s => new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)));
  const ymd = d => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());

  /**
   * Today's date. With `tz` (the Sheet's time zone, e.g. 'Australia/Sydney') it's the book's day, so a phone in
   * Malaysia agrees with the server between midnight and 3 am Sydney time. Without it (or if the device can't do
   * time zones) it's the device's own day.
   */
  function todayISO(tz, now) {
    const d = now || new Date();
    if (tz) {
      try {
        const m = new Intl.DateTimeFormat('en-US', { timeZone: String(tz), year: 'numeric', month: '2-digit', day: '2-digit' })
          .format(d).match(/(\d{1,2})\D+(\d{1,2})\D+(\d{4})/);
        if (m) return m[3] + '-' + pad(+m[1]) + '-' + pad(+m[2]);
      } catch (e) {
        // An unknown time zone or no Intl: fall back to the device's day.
      }
    }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function addDays(s, n) {
    const d = toUTC(s);
    d.setUTCDate(d.getUTCDate() + n);
    return ymd(d);
  }

  const daysBetween = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);
  const monthOf = s => s.slice(0, 7);

  /** Australian financial year: 1 July – 30 June. '2026-06-04' → 'FY2025-26'. */
  function fyOf(s) {
    const y = +s.slice(0, 4);
    const start = +s.slice(5, 7) >= 7 ? y : y - 1;
    return 'FY' + start + '-' + pad((start + 1) % 100);
  }

  const fyStartDate = fy => fy.slice(2, 6) + '-07-01';
  const fyEndDate = fy => (+fy.slice(2, 6) + 1) + '-06-30';

  function addMonths(ym, k) {
    let y = +ym.slice(0, 4);
    let m = +ym.slice(5, 7) - 1 + k;
    y += Math.floor(m / 12);
    m = ((m % 12) + 12) % 12;
    return y + '-' + pad(m + 1);
  }

  function monthRange(from, to) {
    const out = [];
    for (let m = from; m <= to; m = addMonths(m, 1)) out.push(m);
    return out;
  }

  // ---------- bills & subscriptions ----------

  /** How each "Repeats" choice moves a bill's due date on, and roughly what it costs per month. */
  const BILL_REPEATS = {
    none: { label: 'One time', short: 'Once', days: 0, months: 0, perMonth: 0 },
    week: { label: 'Every week', short: 'Weekly', days: 7, months: 0, perMonth: 52 / 12 },
    '2week': { label: 'Every 2 weeks', short: 'Fortnightly', days: 14, months: 0, perMonth: 26 / 12 },
    '4week': { label: 'Every 4 weeks', short: '4-weekly', days: 28, months: 0, perMonth: 13 / 12 },
    month: { label: 'Every month', short: 'Monthly', days: 0, months: 1, perMonth: 1 },
    '3month': { label: 'Every 3 months', short: 'Quarterly', days: 0, months: 3, perMonth: 1 / 3 },
    '6month': { label: 'Every 6 months', short: '6-monthly', days: 0, months: 6, perMonth: 1 / 6 },
    year: { label: 'Every year', short: 'Yearly', days: 0, months: 12, perMonth: 1 / 12 },
  };

  /** A date `n` months on, keeping the bill's usual day (or the month's last day when the month is shorter). */
  function addMonthsKeepDay(s, n, day) {
    const ym = addMonths(s.slice(0, 7), n);
    const last = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
    return ym + '-' + pad(Math.min(day || +s.slice(8, 10), last));
  }

  /** The due date after this one, or '' for a one-time bill. */
  function billNext(b) {
    const r = BILL_REPEATS[b.repeat] || BILL_REPEATS.none;
    if (!validDate(b.date)) return '';
    if (r.days) return addDays(b.date, r.days);
    if (r.months) return addMonthsKeepDay(b.date, r.months, num(b.day) || +b.date.slice(8, 10));
    return '';
  }

  /** Where a bill stands on `today`: overdue, today, soon (inside its reminder window, or 3 days), or later. */
  function billStatus(b, today) {
    const days = daysBetween(today, b.date);
    const before = Math.max(num(b.before), 3);
    return { key: days < 0 ? 'overdue' : days === 0 ? 'today' : days <= before ? 'soon' : 'later', days };
  }

  /** A bill's amount in AUD. Ringgit bills use `rate` (MYR per AUD, today's), or the rate saved with the bill. */
  function billAud(b, rate) {
    if (b.currency !== 'MYR' || !(num(b.fxAmount) > 0)) return round2(num(b.amount));
    const r = num(rate) > 0 ? num(rate) : num(b.fxRate);
    return r > 0 ? round2(num(b.fxAmount) / r) : round2(num(b.amount));
  }

  /** The bill as an expense entry (what Pay fills in, and what "Record automatically" saves). Ringgit bills at `rate`. */
  function billExpense(b, date, rate) {
    const myr = b.currency === 'MYR' && num(b.fxAmount) > 0;
    const r = num(rate) > 0 ? num(rate) : num(b.fxRate);
    return { date: date || b.date, person: b.person, paidBy: b.paidBy || (b.person === SHARED ? '' : b.person), amount: billAud(b, rate),
      category: b.category, description: b.title, splitPct: b.person === SHARED ? b.splitPct : '', fund: '',
      currency: myr ? 'MYR' : '', fxAmount: myr ? num(b.fxAmount) : '', fxRate: myr ? r : '' };
  }

  /** The same bill moved on to its next due date (or finished, for a one-time bill). */
  function billPaid(b, paidOn) {
    const next = billNext(b);
    return Object.assign({}, b, { lastPaid: paidOn || b.date, date: next || b.date, done: next ? '' : 'Yes' });
  }

  // ---------- term deposits ----------

  /**
   * A term deposit's details go at the end of its Wallet account's note (the sheet has no columns for them):
   * "[td 2026-11-25 6m 4.5% remind=3]" = placed on 25 Nov 2026 for 6 months (or "90d" for days), 4.5% a year
   * (optional), remind 3 days before it matures. `note` comes back without the tag.
   */
  const TD_TAG = /\s*\[td ([^\]]*)\]/;
  function tdOf(note) {
    const s = String(note || '');
    const m = TD_TAG.exec(s);
    const rest = s.replace(TD_TAG, '').trim();
    if (!m) return { note: rest, td: null };
    const parts = m[1].trim().split(/\s+/);
    const term = /^(\d+)([md])$/.exec(parts[1] || '');
    if (!validDate(parts[0]) || !term || !(+term[1] > 0)) return { note: rest, td: null };
    const rate = parts.find(p => /^[\d.]+%$/.test(p));
    const remind = parts.find(p => /^remind=\d+$/.test(p));
    const td = { placed: parts[0], term: +term[1], unit: term[2], rate: rate ? num(rate.slice(0, -1)) : 0, remind: remind ? Math.min(30, +remind.slice(7)) : 3 };
    td.maturity = tdMaturity(td);
    td.days = daysBetween(td.placed, td.maturity);
    return { note: rest, td };
  }
  /** The note with a term deposit's tag (or without one, for `td` null). */
  function tdNote(note, td) {
    const rest = tdOf(note).note;
    if (!td) return rest;
    const tag = '[td ' + td.placed + ' ' + td.term + td.unit + (num(td.rate) > 0 ? ' ' + num(td.rate) + '%' : '') + ' remind=' + (isBlank(td.remind) ? 3 : num(td.remind)) + ']';
    return (rest ? rest + ' ' : '') + tag;
  }
  /** When a term deposit matures: placed + term months (same day of the month) or days. */
  const tdMaturity = td => (td.unit === 'd' ? addDays(td.placed, +td.term) : addMonthsKeepDay(td.placed, +td.term, +td.placed.slice(8, 10)));
  /** Simple interest for the term: principal × rate a year × days / 365. */
  const tdInterest = (principal, td) => (td && num(td.rate) > 0 ? round2(num(principal) * num(td.rate) / 100 * td.days / 365) : 0);
  /** A term's length in words: "6 months", "90 days". */
  const tdTermText = td => td.term + ' ' + (td.unit === 'd' ? 'day' : 'month') + (+td.term === 1 ? '' : 's');

  /** The 12 months of a financial year, Jul → Jun. */
  const fyMonths = fy => monthRange(fy.slice(2, 6) + '-07', (+fy.slice(2, 6) + 1) + '-06');

  /** Monday of the week containing the date. */
  function weekStart(s) {
    const d = toUTC(s);
    d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
    return ymd(d);
  }

  // ---------- settings ----------

  const normScale = v => String(v).trim().toUpperCase();

  /** '2025-26' or 'FY2025-26' → 'FY2025-26'. */
  function normFy(v) {
    const t = String(v === null || v === undefined ? '' : v).trim().replace(/^fy\s*/i, '');
    return /^\d{4}-\d{2}$/.test(t) ? 'FY' + t : String(v === null || v === undefined ? '' : v).trim();
  }

  /** 'FY2025-26' → '2025-26', for display. */
  const fyName = fy => String(fy || '').replace(/^FY/, '');

  function settingsOf(raw) {
    raw = raw || {};
    const g = raw.general || {};
    const people = (raw.people || []).filter(p => !isBlank(p.code)).map(p => ({
      code: String(p.code).trim(),
      name: isBlank(p.name) ? String(p.code).trim() : String(p.name).trim(),
      rate: num(p.rate),
      tft: isBlank(p.tft) ? true : yes(p.tft),
      residency: isBlank(p.residency) ? RESIDENT : String(p.residency).trim(),
      hoursPerDay: isBlank(p.hoursPerDay) ? 8 : num(p.hoursPerDay),
      medicare: isBlank(p.medicare) ? true : yes(p.medicare),
      scale: isBlank(p.scale) ? 'Auto' : String(p.scale).trim(),
      colour: p.colour || '#888888',
      usualDays: isBlank(p.usualDays) ? 3 : num(p.usualDays),
    }));
    const funds = (raw.funds || []).filter(f => !isBlank(f.name)).map(f => ({
      name: String(f.name).trim(),
      account: isBlank(f.account) ? 'Unassigned' : String(f.account).trim(),
      colour: f.colour || '#888888',
      icon: isBlank(f.icon) ? '' : String(f.icon).trim(),
    }));
    const allocations = (raw.allocations || []).filter(a => validDate(a.from)).map(a => {
      const p = {};
      funds.forEach(f => { p[f.name] = pct(a.pct && a.pct[f.name]); });
      // person: whose pay this version splits (a person code); empty = everyone's.
      return { from: a.from, person: String(a.person || '').trim(), pct: p, total: sum(funds.map(f => p[f.name])) };
    }).sort((a, b) => (a.from < b.from ? -1 : 1));
    const categories = (raw.categories || []).filter(c => !isBlank(c.name)).map(c => ({
      name: String(c.name).trim(),
      fund: String(c.fund || '').trim(),
      icon: isBlank(c.icon) ? '' : String(c.icon).trim(),
    }));
    if (funds.length && !categories.some(c => c.name === FEE_CATEGORY)) {
      categories.push({ name: FEE_CATEGORY, fund: (funds.find(f => f.name === 'Living Expenses') || funds[0]).name, icon: '💱' });
    }
    const taxYears = {};
    (raw.taxYears || []).filter(t => !isBlank(t.fy)).forEach(t => {
      taxYears[normFy(t.fy)] = {
        superRate: pct(t.superRate),
        litoMax: num(t.litoMax), litoT1: num(t.litoT1), litoR1: pct(t.litoR1),
        litoT2: num(t.litoT2), litoR2: pct(t.litoR2),
        medicareRate: pct(t.medicareRate), medicareThreshold: num(t.medicareThreshold),
        medicareShade: pct(t.medicareShade),
      };
    });
    const brackets = {};
    (raw.brackets || []).filter(b => !isBlank(b.fy)).forEach(b => {
      const k = normFy(b.fy) + '|' + String(b.residency).trim();
      (brackets[k] = brackets[k] || []).push({ over: num(b.over), rate: pct(b.rate) });
    });
    Object.keys(brackets).forEach(k => brackets[k].sort((a, b) => a.over - b.over));
    const withholding = {};
    (raw.withholding || []).filter(w => !isBlank(w.fy)).forEach(w => {
      const k = normFy(w.fy) + '|' + normScale(w.scale);
      (withholding[k] = withholding[k] || []).push({
        lessThan: isBlank(w.lessThan) ? Infinity : num(w.lessThan), a: num(w.a), b: num(w.b),
      });
    });
    Object.keys(withholding).forEach(k => withholding[k].sort((a, b) => a.lessThan - b.lessThan));
    return {
      general: {
        exchangeRate: num(g.exchangeRate),
        startDate: validDate(g.startDate) ? g.startDate : '2000-01-01',
        sharedSplit: isBlank(g.sharedSplit) ? 0.5 : pct(g.sharedSplit),
      },
      people, funds, allocations, categories, taxYears, brackets, withholding,
    };
  }

  /** The ATO withholding scale implied by a person's settings. */
  function autoScale(p) {
    if (p.residency === FOREIGN) return '3';
    if (p.residency === WHM) return 'WHM';
    return p.tft ? '2' : '1';
  }

  const scaleFor = p => (p.scale === 'Auto' ? autoScale(p) : normScale(p.scale));

  // ---------- tax ----------

  /**
   * ATO Schedule 1 weekly withholding: x = whole dollars of weekly earnings + 99 cents,
   * y = a·x − b with the coefficients of the first row where x < "less than",
   * rounded to the nearest dollar (50 cents rounds up). Returns null when the
   * financial year / scale has no coefficients.
   */
  function withhold(gross, fy, scale, S) {
    const rows = S.withholding[fy + '|' + scale];
    if (!rows || !rows.length) return null;
    const x = Math.floor(gross + 1e-9) + 0.99;
    const row = rows.find(r => x < r.lessThan) || rows[rows.length - 1];
    return Math.max(0, Math.round(row.a * x - row.b));
  }

  /** Tax payable on a year's income: brackets − Low Income Tax Offset + Medicare levy. */
  function annualTax(income, fy, person, S, warn) {
    const ty = S.taxYears[fy];
    const rows = S.brackets[fy + '|' + person.residency];
    if (!ty || !rows) {
      warn('Missing tax-year settings or ' + person.residency + ' tax brackets for ' + fy + ', so its end-of-year estimate is not shown.');
      return null;
    }
    const taxable = Math.floor(income + 1e-9);
    let incomeTax = 0;
    rows.forEach((r, i) => {
      const top = i + 1 < rows.length ? rows[i + 1].over : Infinity;
      if (taxable > r.over) incomeTax += (Math.min(taxable, top) - r.over) * r.rate;
    });
    let lito = 0;
    if (person.residency === RESIDENT) {
      if (taxable <= ty.litoT1) lito = ty.litoMax;
      else if (taxable <= ty.litoT2) lito = ty.litoMax - (taxable - ty.litoT1) * ty.litoR1;
      else lito = ty.litoMax - (ty.litoT2 - ty.litoT1) * ty.litoR1 - (taxable - ty.litoT2) * ty.litoR2;
      lito = Math.max(0, Math.min(lito, incomeTax)); // non-refundable
    }
    let medicare = 0;
    if (person.residency === RESIDENT && person.medicare && taxable > ty.medicareThreshold) {
      medicare = Math.min(taxable * ty.medicareRate, (taxable - ty.medicareThreshold) * ty.medicareShade);
    }
    return {
      taxable,
      incomeTax: round2(incomeTax),
      lito: round2(lito),
      medicare: round2(medicare),
      total: round2(incomeTax - lito + medicare),
    };
  }

  /**
   * Who owes whom, like Tricount. An expense paid by one person makes the other owe their
   * share (all of it if it was entirely theirs). A payback from A to B means B owes A more
   * (or A owes B less). `balance` = what the 2nd person owes the 1st (negative: the reverse).
   */
  function splitOf(expenses, paybacks, codes) {
    const a = codes[0];
    const b = codes[1];
    const events = [];
    if (codes.length >= 2) {
      expenses.forEach(r => {
        if (!r.paidBy) return;
        const other = r.paidBy === a ? b : a;
        const owed = r.shares[other] || 0;
        if (owed > 0.004) {
          events.push({ kind: 'expense', id: r.id, date: r.date, payer: r.paidBy, other, amount: r.amount, owed, title: r.description || r.category, category: r.category });
        }
      });
      paybacks.forEach(r => events.push({ kind: 'payback', id: r.id, date: r.date, from: r.from, to: r.to, amount: r.amount, note: r.note }));
    }
    events.sort(byDate);
    let balance = 0;
    let openFrom = 0;
    events.forEach((e, i) => {
      if (e.kind === 'expense') balance += e.payer === a ? e.owed : -e.owed;
      else balance += e.from === a ? e.amount : -e.amount;
      balance = round2(balance);
      e.balance = balance;
      if (Math.abs(balance) < 0.005) openFrom = i + 1; // everything up to here was settled
    });
    const debtor = balance > 0.004 ? b : balance < -0.004 ? a : '';
    return { balance, amount: Math.abs(balance), debtor, creditor: debtor ? (debtor === a ? b : a) : '', events, openFrom };
  }

  /**
   * The budget split for pay on `date` (versions sorted by date). A person's own versions win:
   * their latest one from on or before the date, else the latest one for everyone (no person),
   * else the first one for everyone (or the person's first, or the first of all), as before.
   */
  function allocationFor(date, versions, person) {
    const latest = list => { let v = null; list.forEach(a => { if (a.from <= date) v = a; }); return v; };
    const own = person ? versions.filter(a => a.person === person) : [];
    const everyone = versions.filter(a => !a.person);
    return latest(own) || latest(everyone) || everyone[0] || own[0] || versions[0] || null;
  }

  /**
   * What a transfer does. `rate` is always MYR per 1 AUD, whichever way the money goes. The fee is
   * in the sending currency: added on top of the amount, or (feeIn) taken out of it before converting.
   * An amount typed into "received" replaces the worked-out one.
   */
  function walletTransfer(fromCur, toCur, r, defaultRate) {
    const cross = fromCur !== toCur;
    const amount = round2(num(r.amount));
    const fee = round2(num(r.fee));
    const feeIn = yes(r.feeIn);
    const rate = cross ? num(r.rate) || defaultRate || 0 : 0;
    const converted = round2(feeIn ? amount - fee : amount);
    const left = round2(feeIn ? amount : amount + fee);
    const worked = !cross ? converted : !rate ? 0 : fromCur === 'AUD' ? converted * rate : converted / rate;
    const received = round2(!cross || isBlank(r.received) ? worked : num(r.received));
    const realRate = !cross || !left || !received ? 0 : fromCur === 'AUD' ? received / left : left / received;
    const fx = rate || defaultRate || 0;
    return { cross, amount, fee, feeIn, rate, converted, left, received, realRate, feeAUD: round2(fromCur === 'MYR' ? (fx ? fee / fx : 0) : fee) };
  }

  /** One account in one month: money in, money out, and its balance at the end of each day (as shown on the card). */
  function walletMonth(w, ym, today) {
    const changes = w.events.filter(e => e.month === ym).map(e => e.change);
    const daysInMonth = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
    const lastDay = ym === monthOf(today) ? +today.slice(8, 10) : ym > monthOf(today) ? 0 : daysInMonth;
    const days = [];
    for (let d = 1; d <= lastDay; d++) {
      const date = ym + '-' + pad(d);
      const past = w.events.filter(e => e.date <= date);
      const value = past.length ? past[past.length - 1].balance : w.date && w.date <= date ? w.start : null;
      days.push({ date, balance: value === null ? null : (w.debt ? -value : value) });
    }
    return { in: round2(sum(changes.filter(c => c > 0))), out: round2(-sum(changes.filter(c => c < 0))), days };
  }

  // ---------- main ----------

  function compute(data, opts) {
    data = data || {};
    opts = opts || {};
    const today = opts.today || todayISO();
    const S = settingsOf(data.settings);
    const warnings = [];
    const warn = msg => { if (warnings.indexOf(msg) < 0) warnings.push(msg); };

    const codes = S.people.map(p => p.code);
    const keys = codes.concat(ALL);
    const byCode = {};
    S.people.forEach(p => { byCode[p.code] = p; });
    const fundNames = S.funds.map(f => f.name);
    const fundAccount = {};
    S.funds.forEach(f => { fundAccount[f.name] = f.account; });
    /** The bank account a fund's money was in on `date` (see ACCOUNT_MOVES). */
    const accountOn = (f, date) => {
      const now = fundAccount[f];
      if (!now || now === 'Unassigned') return now;
      const past = (ACCOUNT_MOVES[f] || []).filter(m => m.account !== now && date < m.before).sort((x, y) => (x.before < y.before ? -1 : 1))[0];
      return past ? past.account : now;
    };
    /** The funds whose money can be in a bank account: the ones mapped to it, plus ALSO_HELD_WITH. */
    const heldIn = a => fundNames.filter(f => fundAccount[f] === a).concat(fundNames.filter(f => fundAccount[f] !== a &&
      ALSO_HELD_WITH[f] && fundAccount[ALSO_HELD_WITH[f]] === a && a !== 'Unassigned' && !jointAccount(a)));
    /** An adjustment's fund and the account it's in: "Savings@GoalSaver", or a plain fund in its own account. */
    const fundAt = (v, date, tagged) => {
      const ref = fundRef(v);
      ref.account = ref.account || tagged || '';
      if (!ref.fund) return { fund: '', account: '' };
      const ok = ref.account && fundAccount[ref.fund] && heldIn(ref.account).indexOf(ref.fund) >= 0;
      return { fund: ref.fund, account: ok ? ref.account : accountOn(ref.fund, date) || '' };
    };
    const catFund = {};
    S.categories.forEach(c => { catFund[c.name] = c.fund; });

    if (codes.length !== 2) warn('The tracker expects exactly two people in Settings → People (found ' + codes.length + ').');
    if (!S.allocations.length) warn('No budget allocation is set. Add one in Settings → Allocation.');
    S.allocations.forEach(a => {
      if (Math.abs(a.total - 1) > 0.00005) {
        warn('The budget allocation ' + (a.person ? 'for ' + a.person + ' ' : '') + 'from ' + a.from + ' adds up to ' + (a.total * 100).toFixed(2) + '%, not 100%.');
      }
      if (a.person && codes.indexOf(a.person) < 0) warn('The budget allocation from ' + a.from + ' is for unknown person "' + a.person + '", so no pay uses it.');
    });
    S.categories.forEach(c => {
      if (fundNames.indexOf(c.fund) < 0) warn('Category "' + c.name + '" is mapped to "' + c.fund + '", which is not a fund.');
    });

    // --- income ---
    const income = (data.income || []).map(r => {
      if (!validDate(r.date)) { warn('A pay entry has no valid date and was skipped.'); return null; }
      const p = byCode[r.person];
      if (!p) { warn('Pay on ' + r.date + ' is for unknown person "' + r.person + '" and was skipped.'); return null; }
      const fy = fyOf(r.date);
      const days = num(r.days);
      const hoursPerDay = isBlank(r.hoursPerDay) ? p.hoursPerDay : num(r.hoursPerDay);
      const extraHours = num(r.extraHours);
      const hours = days * hoursPerDay + extraHours;
      const rate = isBlank(r.rate) ? p.rate : num(r.rate);
      const gross = round2(hours * rate);
      const scale = isBlank(r.scale) || r.scale === 'Auto' ? scaleFor(p) : normScale(r.scale);
      let calcTax = withhold(gross, fy, scale, S);
      if (calcTax === null) {
        warn('No withholding coefficients for ' + fy + ' scale ' + scale + ', so tax shows as $0. Add them in Settings → Tax tables.');
        calcTax = 0;
      }
      const hasActual = !isBlank(r.actualTax);
      const actualTax = hasActual ? round2(num(r.actualTax)) : null;
      const tax = hasActual ? actualTax : calcTax;
      const ty = S.taxYears[fy];
      if (!ty) warn('No tax-year settings for ' + fy + ', so super shows as $0. Add a row in Settings → Tax tables.');
      const superRate = ty ? ty.superRate : 0;
      const otherNet = round2(num(r.otherNet)); // other income (gift, refund, side job…): added to net, no super
      const wallet = otherNet ? walletPart(r, otherNet) : null; // only other income can go into a Wallet account
      const intoFund = !wallet && fundNames.indexOf(String(r.intoFund || '').trim()) >= 0 ? String(r.intoFund).trim() : '';
      const otherTaxable = otherNet && yes(r.otherTaxable) ? otherNet : 0;
      const net = round2(gross - tax + otherNet);
      const version = allocationFor(r.date, S.allocations, p.code);
      const alloc = {};
      // Pay is split by the budget %; other income too, unless it goes into one chosen fund.
      const splitPart = intoFund || wallet ? net - otherNet : net;
      fundNames.forEach(f => { alloc[f] = version ? splitPart * (version.pct[f] || 0) : 0; });
      if (intoFund) alloc[intoFund] += otherNet;
      return {
        id: r.id, date: r.date, person: p.code, fy, month: monthOf(r.date), week: weekStart(r.date),
        days, hoursPerDay, extraHours, hours, rate, scale, gross, calcTax, actualTax, tax,
        taxDiff: hasActual ? round2(actualTax - calcTax) : 0,
        otherNet, intoFund, wallet, otherTaxable, net, superRate, superAmt: round2(gross * superRate), alloc, note: r.note || '',
        transferred: validDate(String(r.transferred || '')) ? r.transferred : '',
        isPay: gross > 0, // wages; other income alone (gift, refund…) isn't moved to the savings accounts
      };
    }).filter(Boolean).sort(byDate);

    // --- expenses ---
    const expenses = (data.expenses || []).map(r => {
      if (!validDate(r.date)) { warn('An expense has no valid date and was skipped.'); return null; }
      const amount = round2(num(r.amount));
      const category = String(r.category || '').trim();
      const chosen = String(r.fund || '').trim();
      const wallet = walletPart(r, amount); // paid from a Wallet account (e.g. in Malaysia): no fund pays it
      const fund = wallet ? '' : fundNames.indexOf(chosen) >= 0 ? chosen : (catFund[category] || '');
      if (!fund && !wallet) warn('Expense category "' + category + '" has no fund, so it is left out of fund balances. Map it in Settings → Categories.');
      const shares = {};
      let splitPct = null;
      if (r.person === SHARED && codes.length >= 2) {
        splitPct = isBlank(r.splitPct) ? S.general.sharedSplit : pct(r.splitPct);
        shares[codes[0]] = round2(amount * splitPct); // whole cents: an odd cent goes to the first person
        shares[codes[1]] = round2(amount - shares[codes[0]]);
      } else if (byCode[r.person]) {
        shares[r.person] = amount;
      } else {
        warn('An expense on ' + r.date + ' has unknown person "' + r.person + '" and was skipped.');
        return null;
      }
      // A shared expense paid from a joint account (e.g. Tuition Fund in Shared Saving) is paid by
      // both of you already, so nobody owes anyone for it, whoever was picked as the payer.
      // From a Malaysian account: joint when the account is shared (only shared ones are known to both of you).
      const joint = r.person === SHARED && (wallet ? (data.wallets || []).some(w => String(w.id) === wallet.walletId && w.owner === SHARED) : jointAccount(fundAccount[fund]));
      return {
        id: r.id, date: r.date, month: monthOf(r.date), fy: fyOf(r.date), person: r.person,
        amount, category, description: r.description || '', splitPct, fund, wallet, shares,
        paidBy: !joint && byCode[r.paidBy] ? r.paidBy : '', joint,
      };
    }).filter(Boolean).sort(byDate);

    // --- adjustments ---
    let adjustments = (data.adjustments || []).map(r => {
      if (!validDate(r.date)) { warn('An adjustment has no valid date and was skipped.'); return null; }
      if (!byCode[r.person]) { warn('An adjustment on ' + r.date + ' has unknown person "' + r.person + '" and was skipped.'); return null; }
      const tags = accountTags(r.note);
      const from = fundAt(r.fromFund, r.date, tags.from);
      const to = fundAt(r.toFund, r.date, tags.to);
      const fromFund = from.fund;
      const toFund = to.fund;
      if (!fromFund && !toFund) { warn('An adjustment on ' + r.date + ' has no fund and was skipped.'); return null; }
      [fromFund, toFund].forEach(f => {
        if (f && fundNames.indexOf(f) < 0) warn('An adjustment on ' + r.date + ' uses unknown fund "' + f + '".');
      });
      const fromAccount = from.account;
      const toAccount = to.account;
      return {
        id: r.id, date: r.date, month: monthOf(r.date), person: r.person, fromFund, toFund, fromAccount, toAccount,
        type: fromFund && toFund ? 'Transfer' : toFund ? 'Add' : 'Deduct',
        betweenAccounts: !!(fromAccount && toAccount && fromAccount !== toAccount),
        amount: round2(num(r.amount)), note: tags.note,
      };
    }).filter(Boolean);
    // A move between accounts within one fund (Savings → Savings in GoalSaver) is saved as two halves,
    // "ID" (taken out) and "ID-in" (put in), since the sheet won't take the same fund twice. Join them up.
    const adjById = {};
    adjustments.forEach(r => { adjById[r.id] = r; });
    adjustments = adjustments.filter(r => {
      const out = /-in$/.test(String(r.id)) && r.type === 'Add' ? adjById[String(r.id).slice(0, -3)] : null;
      if (!out || out.type !== 'Deduct' || out.joined) return true;
      Object.assign(out, { toFund: r.toFund, toAccount: r.toAccount, type: 'Transfer', joined: true, betweenAccounts: out.fromAccount !== r.toAccount });
      return false;
    }).sort(byDate);

    // --- bank interest (adds to a fund, and counts as taxable income) ---
    const interest = (data.interest || []).map(r => {
      if (!validDate(r.date)) { warn('An interest entry has no valid date and was skipped.'); return null; }
      const amount = round2(num(r.amount));
      const wallet = walletPart(r, amount); // paid into a Wallet account (e.g. in Malaysia): no fund gets it
      const saved = String(r.fund || '').trim();
      if (!wallet && !fundAccount[saved]) { warn('Interest on ' + r.date + ' uses unknown fund "' + saved + '" and was skipped.'); return null; }
      const fund = wallet ? '' : interestFundIn(accountOn(saved, r.date), S.funds.map(f => ({ name: f.name, account: accountOn(f.name, r.date) }))); // whatever fund was picked, the account's interest fund gets it
      const shares = {};
      if (r.person === SHARED && codes.length >= 2) {
        shares[codes[0]] = round2(amount * S.general.sharedSplit);
        shares[codes[1]] = round2(amount - shares[codes[0]]);
      } else if (byCode[r.person]) {
        shares[r.person] = amount;
      } else {
        warn('Interest on ' + r.date + ' has unknown person "' + r.person + '" and was skipped.');
        return null;
      }
      return {
        id: r.id, date: r.date, month: monthOf(r.date), fy: fyOf(r.date), person: r.person,
        fund, account: wallet ? '' : accountOn(fund, r.date), wallet, amount, shares, note: r.note || '',
      };
    }).filter(Boolean).sort(byDate);

    // --- paybacks: money one of us gave the other (paying back, or lending) ---
    const paybacks = (data.paybacks || []).map(r => {
      if (!validDate(r.date)) { warn('A payback has no valid date and was skipped.'); return null; }
      if (!byCode[r.from] || !byCode[r.to] || r.from === r.to) { warn('A payback on ' + r.date + ' needs two different people and was skipped.'); return null; }
      return { id: r.id, date: r.date, month: monthOf(r.date), from: r.from, to: r.to, amount: round2(num(r.amount)), note: r.note || '' };
    }).filter(Boolean).sort(byDate);
    const split = splitOf(expenses, paybacks, codes);

    // --- weekly / monthly / FY income totals ---
    function newTotals() {
      const t = { count: 0, hours: 0, gross: 0, calcTax: 0, tax: 0, taxDiff: 0, net: 0, superAmt: 0, otherNet: 0, otherTaxable: 0, alloc: {} };
      fundNames.forEach(f => { t.alloc[f] = 0; });
      return t;
    }
    function addTotals(t, r) {
      t.count++;
      ['hours', 'gross', 'calcTax', 'tax', 'taxDiff', 'net', 'superAmt', 'otherNet', 'otherTaxable'].forEach(k => { t[k] += r[k]; });
      fundNames.forEach(f => { t.alloc[f] += r.alloc[f]; });
    }
    function bucket(map, key, extra) {
      if (!map[key]) {
        map[key] = Object.assign({ by: {}, spend: {}, interest: {} }, extra);
        keys.forEach(k => { map[key].by[k] = newTotals(); map[key].spend[k] = 0; map[key].interest[k] = 0; });
      }
      return map[key];
    }
    const weekly = {};
    const monthly = {};
    const fyTotals = {};
    income.forEach(r => {
      [bucket(weekly, r.week, { week: r.week }), bucket(monthly, r.month, { month: r.month, fy: r.fy }), bucket(fyTotals, r.fy, { fy: r.fy })]
        .forEach(b => { addTotals(b.by[r.person], r); addTotals(b.by[ALL], r); });
    });

    // --- spending by month and category ---
    const catByMonth = {};
    keys.forEach(k => { catByMonth[k] = {}; });
    expenses.forEach(r => {
      const m = bucket(monthly, r.month, { month: r.month, fy: r.fy });
      const f = bucket(fyTotals, r.fy, { fy: r.fy });
      Object.keys(r.shares).forEach(c => {
        [c, ALL].forEach(k => {
          m.spend[k] += r.shares[c];
          f.spend[k] += r.shares[c];
          const cm = catByMonth[k][r.month] = catByMonth[k][r.month] || {};
          cm[r.category] = (cm[r.category] || 0) + r.shares[c];
        });
      });
    });

    interest.forEach(r => {
      [bucket(monthly, r.month, { month: r.month, fy: r.fy }), bucket(fyTotals, r.fy, { fy: r.fy })].forEach(b => {
        Object.keys(r.shares).forEach(c => { b.interest[c] += r.shares[c]; b.interest[ALL] += r.shares[c]; });
      });
    });

    // --- fund balances since the start date ---
    const start = S.general.startDate;
    let last = today;
    [income, expenses, adjustments, interest].forEach(list => list.forEach(r => { if (r.date > last) last = r.date; }));
    const balMonths = start <= last ? monthRange(monthOf(start), monthOf(last)) : [];
    const balances = {};
    keys.forEach(k => {
      const funds = {};
      fundNames.forEach(f => {
        const monthlySpend = {};
        balMonths.forEach(m => { monthlySpend[m] = 0; });
        funds[f] = { allocated: 0, monthly: monthlySpend, expenses: 0, adjIn: 0, adjOut: 0, interest: 0 };
      });
      balances[k] = { months: balMonths, funds, adjustments: [] };
    });
    income.forEach(r => {
      if (r.date < start) return;
      [r.person, ALL].forEach(k => fundNames.forEach(f => { balances[k].funds[f].allocated += r.alloc[f]; }));
    });
    expenses.forEach(r => {
      if (r.date < start || !balances[ALL].funds[r.fund]) return;
      Object.keys(r.shares).forEach(c => {
        [c, ALL].forEach(k => {
          const F = balances[k].funds[r.fund];
          F.monthly[r.month] += r.shares[c];
          F.expenses += r.shares[c];
        });
      });
    });
    adjustments.forEach(r => {
      if (r.date < start) return;
      [r.person, ALL].forEach(k => {
        const B = balances[k];
        if (B.funds[r.fromFund]) B.funds[r.fromFund].adjOut += r.amount;
        if (B.funds[r.toFund]) B.funds[r.toFund].adjIn += r.amount;
        B.adjustments.push(r);
      });
    });
    interest.forEach(r => {
      if (r.date < start || r.wallet) return;
      Object.keys(r.shares).forEach(c => [c, ALL].forEach(k => { balances[k].funds[r.fund].interest += r.shares[c]; }));
    });
    keys.forEach(k => {
      const B = balances[k];
      const total = { allocated: 0, expenses: 0, adjustments: 0, interest: 0, balance: 0, available: 0, monthly: {} };
      balMonths.forEach(m => { total.monthly[m] = 0; });
      const byAccount = {};
      fundNames.forEach(f => {
        const F = B.funds[f];
        F.adjustments = F.adjIn - F.adjOut;
        F.available = F.allocated + F.adjustments + F.interest;
        F.balance = F.available - F.expenses;
        F.usedPct = F.available > 0 ? F.expenses / F.available : (F.expenses > 0 ? 1 : 0);
        total.allocated += F.allocated;
        total.expenses += F.expenses;
        total.adjustments += F.adjustments;
        total.interest += F.interest;
        total.available += F.available;
        total.balance += F.balance;
        balMonths.forEach(m => { total.monthly[m] += F.monthly[m]; });
        byAccount[fundAccount[f]] = (byAccount[fundAccount[f]] || 0) + F.balance;
      });
      total.usedPct = total.available > 0 ? total.expenses / total.available : 0;
      total.balanceMYR = total.balance * S.general.exchangeRate;
      B.total = total;
      B.byAccount = byAccount;
    });

    // --- bank accounts since the start date ---
    // Each account holds the funds mapped to it, so its balance always equals the sum of
    // those funds' balances. Moves between funds in the same account don't touch the account.
    const accountNames = S.funds.map(f => f.account)
      .concat(...S.funds.map(f => (ACCOUNT_MOVES[f.name] || []).filter(m => m.account !== f.account && fundAccount[f.name] !== 'Unassigned').map(m => m.account)))
      .filter((a, i, arr) => arr.indexOf(a) === i);
    const FLOWS = ['allocated', 'interest', 'spent', 'transferIn', 'transferOut', 'added', 'deducted'];
    const ledgers = {};
    keys.forEach(k => {
      ledgers[k] = {};
      accountNames.forEach(a => {
        const months = {};
        balMonths.forEach(m => {
          months[m] = {};
          FLOWS.forEach(x => { months[m][x] = 0; });
        });
        const byFund = {}; // how much of the balance belongs to each fund kept here
        heldIn(a).forEach(f => { byFund[f] = 0; });
        ledgers[k][a] = { months, funds: heldIn(a), byFund };
        FLOWS.forEach(x => { ledgers[k][a][x] = 0; });
      });
    });
    const OUT_FLOWS = ['spent', 'transferOut', 'deducted'];
    const bump = (k, account, month, flow, v, fund) => {
      const L = ledgers[k][account];
      if (!L) return;
      L[flow] += v;
      if (L.months[month]) L.months[month][flow] += v;
      if (fund) L.byFund[fund] = (L.byFund[fund] || 0) + (OUT_FLOWS.indexOf(flow) >= 0 ? -v : v);
    };
    // Each account's history (tap an account): { date, amount (+ in / − out), kind + id of the entry it came from, what }.
    keys.forEach(k => accountNames.forEach(a => { ledgers[k][a].items = []; }));
    const item = (k, account, amount, it) => {
      const L = ledgers[k] && ledgers[k][account];
      if (L && Math.abs(amount) > 0.004) L.items.push(Object.assign({ amount: round2(amount) }, it));
    };
    /** An entry's amounts per account: for the person (their share) and for both of us (the whole). */
    const itemBoth = (person, perAccount, it) => Object.keys(perAccount).forEach(a => {
      item(person, a, perAccount[a], it);
      item(ALL, a, perAccount[a], it);
    });

    // Bank accounts follow the real money; the funds above are the budget (what the money is for).
    // Monthly plan: a pay lands in the Everyday Account (payIn) and leaves it when its transfer is marked done: the
    // weekly accounts' shares (GoalSaver, Visa GoalSaver) to them, everything else to the plan's pay account
    // (Self Saving). The month's Shared Saving shares leave Self Saving with the $0 "Monthly savings transfer" entry,
    // and the Everyday top-ups move what their notes say between Self Saving and the Everyday Account.
    const payIn = fundAccount['Living Expenses'] || (S.funds[0] || {}).account || '';
    const weeklyAccounts = accountNames.filter(a => fundNames.some(f => fundAccount[f] === a && PLAN_WEEKLY_FUNDS.indexOf(f) >= 0));
    const physical = r => onPlan(r) && !!payIn && !!ledgers[ALL][payIn] && !!ledgers[ALL][planOf(r.person).payAccount];
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const dmy = d => +d.slice(8) + ' ' + MONTHS[+d.slice(5, 7) - 1].slice(0, 3);

    income.forEach(r => {
      if (r.date < start) return;
      const who = byCode[r.person] ? byCode[r.person].name || r.person : r.person;
      if (!physical(r)) {
        const per = {};
        fundNames.forEach(f => { const a = accountOn(f, r.date); per[a] = (per[a] || 0) + r.alloc[f]; });
        [r.person, ALL].forEach(k => fundNames.forEach(f => bump(k, accountOn(f, r.date), r.month, 'allocated', r.alloc[f], f)));
        // Whole cents, as the bank has them: the other accounts get their share to the cent (what was moved on payday),
        // the account the pay landed in keeps the rest. The difference to the exact shares has no fund.
        const accs = Object.keys(per).filter(a => Math.abs(per[a]) > 1e-9);
        const main = accs.indexOf(payIn) >= 0 ? payIn : accs[0];
        const whole = round2(accs.reduce((s, a) => s + per[a], 0));
        accs.forEach(a => {
          const c = a === main ? round2(whole - accs.filter(x => x !== main).reduce((s, x) => s + round2(per[x]), 0)) : round2(per[a]);
          const d = c - per[a];
          if (Math.abs(d) > 1e-9) [r.person, ALL].forEach(k => bump(k, a, r.month, 'allocated', d));
          per[a] = c;
        });
        itemBoth(r.person, per, { date: r.date, kind: 'income', id: r.id, person: r.person, what: (r.isPay ? 'Pay' : 'Other income') + ' · ' + who, note: r.note || '' });
        return;
      }
      const plan = planOf(r.person);
      [r.person, ALL].forEach(k => fundNames.forEach(f => bump(k, payIn, r.month, 'allocated', r.alloc[f], f)));
      itemBoth(r.person, { [payIn]: r.net }, { date: r.date, kind: 'income', id: r.id, person: r.person, what: 'Pay · ' + who });
      if (!r.transferred) return; // not moved yet: the whole pay is still in the Everyday Account
      const T = r.transferred < r.date ? r.date : r.transferred;
      const moved = {};
      fundNames.forEach(f => {
        const v = r.alloc[f];
        if (!v) return;
        const acc = accountOn(f, T);
        const to = weeklyAccounts.indexOf(acc) >= 0 && acc !== plan.payAccount && acc !== payIn ? acc : plan.payAccount;
        if (to === payIn) return;
        moved[to] = (moved[to] || 0) + v;
        [r.person, ALL].forEach(k => { bump(k, payIn, monthOf(T), 'transferOut', v, f); bump(k, to, monthOf(T), 'transferIn', v, f); });
      });
      // The bank moves whole cents, as the Move to savings card says: each weekly account its share to the cent, the
      // rest what's left of the pay. The difference to the exact shares goes with the transfer (no fund).
      const tos = Object.keys(moved);
      const cents = {};
      tos.filter(a => a !== plan.payAccount).forEach(a => { cents[a] = round2(moved[a]); });
      if (moved[plan.payAccount] !== undefined) cents[plan.payAccount] = round2(r.net - tos.filter(a => a !== plan.payAccount).reduce((s, a) => s + cents[a], 0));
      tos.forEach(a => {
        const d = cents[a] - moved[a];
        if (Math.abs(d) > 1e-9) [r.person, ALL].forEach(k => { bump(k, payIn, monthOf(T), 'transferOut', d); bump(k, a, monthOf(T), 'transferIn', d); });
        moved[a] = cents[a];
      });
      const it = { date: T, kind: 'income', id: r.id, person: r.person };
      itemBoth(r.person, { [payIn]: -tos.reduce((s, a) => s + moved[a], 0) }, Object.assign({ what: 'Moved to savings', note: who + '’s ' + dmy(r.date) + ' pay → ' + tos.join(', ') }, it));
      tos.forEach(a => itemBoth(r.person, { [a]: moved[a] }, Object.assign({ what: 'From ' + who + '’s ' + dmy(r.date) + ' pay' }, it)));
    });
    expenses.forEach(r => {
      if (r.date < start || !fundAccount[r.fund]) return;
      const a = accountOn(r.fund, r.date);
      Object.keys(r.shares).forEach(c => [c, ALL].forEach(k => bump(k, a, r.month, 'spent', r.shares[c], r.fund)));
      const it = { date: r.date, kind: 'expenses', id: r.id, person: r.person, what: r.description || r.category, note: r.description ? r.category : '' };
      Object.keys(r.shares).forEach(c => item(c, a, -r.shares[c], it));
      item(ALL, a, -Object.keys(r.shares).reduce((s, c) => s + r.shares[c], 0), it);
    });
    const planNote = (r, prefix) => planOf(r.person) && String(r.note || '').indexOf(prefix) === 0;
    adjustments.forEach(r => {
      if (r.date < start) return;
      const note = String(r.note || '');
      const it = { date: r.date, kind: 'adjustments', id: r.id, person: r.person, what: note || 'Adjustment' };
      const move = (from, to, v, fund) => {
        if (!(v > 0.004) || from === to || !ledgers[ALL][from] || !ledgers[ALL][to]) return;
        [r.person, ALL].forEach(k => { bump(k, from, r.month, 'transferOut', v, fund); bump(k, to, r.month, 'transferIn', v, fund); });
        itemBoth(r.person, { [from]: -v, [to]: v }, it);
      };
      if (planNote(r, TOP_UP_NOTE) && payIn) {
        // The money the top-up moved between Self Saving and the Everyday Account (said in the note).
        const pa = planOf(r.person).payAccount;
        const rest = restBy(r);
        const there = /moved \$([\d,]+\.\d{2}) from /.exec(note);
        const back = /moved \$([\d,]+\.\d{2}) back to /.exec(note);
        // An entry that is itself that move (same accounts, within a cent) moves its own amount: that's what an
        // edit changes (the app rewrites the note too, but an entry edited before that still comes out right).
        const own = (x, from, to) => (r.fromAccount === from && r.toAccount === to && Math.abs(r.amount - x) < 0.015 ? r.amount : x);
        if (rest) move(pa, payIn, rest, 'Living Expenses');
        else if (there) move(pa, payIn, own(Number(there[1].replace(/,/g, '')), pa, payIn), 'Living Expenses');
        else if (back) move(payIn, pa, own(Number(back[1].replace(/,/g, '')), payIn, pa), 'Living Expenses');
        // Left over kept as Savings (Living Expenses ↔ Savings) only changes the budget: the money stays where it is.
        if (r.fromFund && r.toFund) return;
      }
      if (planNote(r, MONTH_MOVE_NOTE) && payIn) {
        // The month's shares for the other accounts (Shared Saving: Tuition + GPGZ) leave Self Saving.
        const x = /^Monthly savings transfer (\w+) (\d{4})/.exec(note);
        const mi = x ? MONTHS.indexOf(x[1]) : -1;
        if (mi >= 0) {
          const ym = x[2] + '-' + String(mi + 1).padStart(2, '0');
          const pa = planOf(r.person).payAccount;
          const pays = income.filter(p => p.person === r.person && onPlan(p) && p.month === ym);
          const per = {};
          fundNames.forEach(f => {
            const a = accountOn(f, r.date);
            if (a === pa || a === payIn || weeklyAccounts.indexOf(a) >= 0) return;
            const v = pays.reduce((s, p) => s + p.alloc[f], 0);
            if (Math.abs(v) < 0.005) return;
            per[a] = (per[a] || 0) + v;
            [r.person, ALL].forEach(k => { bump(k, pa, r.month, 'transferOut', v, f); bump(k, a, r.month, 'transferIn', v, f); });
          });
          // to the cent, as the bank moved it
          Object.keys(per).forEach(a => {
            const d = round2(per[a]) - per[a];
            if (Math.abs(d) > 1e-9) [r.person, ALL].forEach(k => { bump(k, pa, r.month, 'transferOut', d); bump(k, a, r.month, 'transferIn', d); });
            per[a] = round2(per[a]);
          });
          const tot = Object.keys(per).reduce((s, a) => s + per[a], 0);
          if (tot) itemBoth(r.person, Object.assign({ [pa]: -tot }, per), it);
        }
        return;
      }
      [r.person, ALL].forEach(k => {
        if (r.fromAccount && r.fromAccount === r.toAccount) {
          // Between two funds in the same account: the account's total stays the same.
          const L = ledgers[k][r.fromAccount];
          if (L && r.fromFund !== r.toFund) {
            L.byFund[r.fromFund] = (L.byFund[r.fromFund] || 0) - r.amount;
            L.byFund[r.toFund] = (L.byFund[r.toFund] || 0) + r.amount;
          }
          return;
        }
        if (r.fromAccount) bump(k, r.fromAccount, r.month, r.toAccount ? 'transferOut' : 'deducted', r.amount, r.fromFund);
        if (r.toAccount) bump(k, r.toAccount, r.month, r.fromAccount ? 'transferIn' : 'added', r.amount, r.toFund);
      });
      if (r.fromAccount !== r.toAccount) {
        const per = {};
        if (r.fromAccount) per[r.fromAccount] = -r.amount;
        if (r.toAccount) per[r.toAccount] = r.amount;
        itemBoth(r.person, per, it);
      }
    });
    interest.forEach(r => {
      if (r.date < start || r.wallet) return;
      Object.keys(r.shares).forEach(c => [c, ALL].forEach(k => bump(k, r.account, r.month, 'interest', r.shares[c], r.fund)));
      const it = { date: r.date, kind: 'interest', id: r.id, person: r.person, what: 'Interest' + (r.note ? ' · ' + r.note : '') };
      Object.keys(r.shares).forEach(c => item(c, r.account, r.shares[c], it));
      item(ALL, r.account, Object.keys(r.shares).reduce((s, c) => s + r.shares[c], 0), it);
    });
    const flowIn = x => x.allocated + x.interest + x.transferIn + x.added;
    const flowOut = x => x.spent + x.transferOut + x.deducted;
    keys.forEach(k => accountNames.forEach(a => {
      const L = ledgers[k][a];
      let running = 0;
      balMonths.forEach(m => {
        const x = L.months[m];
        x.in = flowIn(x);
        x.out = flowOut(x);
        running += x.in - x.out;
        x.balance = running;
      });
      L.in = flowIn(L);
      L.out = flowOut(L);
      L.balance = L.in - L.out;
      L.balanceMYR = L.balance * S.general.exchangeRate;
    }));
    // A fund that moved account (ACCOUNT_MOVES) has money in both, so account totals come from the ledgers.
    keys.forEach(k => {
      const byAccount = {};
      accountNames.forEach(a => { if (ledgers[k][a].funds.length || Math.abs(ledgers[k][a].balance) > 0.004) byAccount[a] = ledgers[k][a].balance; });
      balances[k].byAccount = byAccount;
    });

    // --- wallet: the real money in each account, in that account's own currency ---
    // `data.viewer` is whoever's device this is: the server only sends that person's accounts and shared ones.
    // Their bank accounts above come first, with the balances of the Accounts page; the rest are balances you record.
    const viewer = byCode[data.viewer] ? data.viewer : '';
    const walletById = {};
    const toWallet = r => {
      const type = WALLET_TYPES[r.type] ? r.type : 'bank';
      const currency = r.currency === 'MYR' ? 'MYR' : 'AUD';
      const debt = !!WALLET_TYPES[type].debt;
      const opening = round2(num(r.opening));
      const w = {
        id: String(r.id), date: validDate(r.date) ? r.date : '', name: String(r.name || '').trim(), currency, country: currency === 'MYR' ? 'MY' : 'AU',
        type, debt, owner: byCode[r.owner] ? r.owner : SHARED, number: String(r.number || ''), opening, start: debt ? -opening : opening,
        colour: r.colour || '', badge: String(r.badge || ''), logo: String(r.logo || ''), note: tdOf(r.note).note, td: tdOf(r.note).td, closed: yes(r.closed), linked: r.linked || '',
      };
      walletById[w.id] = w;
      return w;
    };
    const savedWallets = data.wallets || [];
    const linkedWallets = !viewer ? [] : accountNames.map(a => {
      const owner = jointAccount(a) ? SHARED : viewer;
      const id = 'link:' + owner + ':' + a;
      const look = savedWallets.find(r => String(r.id) === id) || {}; // the bank, colour and digits chosen for it
      return toWallet(Object.assign({ name: a }, look, { id, date: start, currency: 'AUD', type: 'bank', owner, opening: 0, closed: '', linked: a }));
    });
    const wallets = linkedWallets.concat(savedWallets.filter(r => String(r.id).indexOf('link:') !== 0).map(toWallet));
    const walletChecks = (data.walletChecks || []).map(r => {
      if (!validDate(r.date)) { warn('A wallet balance has no valid date and was skipped.'); return null; }
      if (!walletById[r.walletId]) { warn('A wallet balance on ' + r.date + ' is for an account that no longer exists and was skipped.'); return null; }
      return { id: r.id, date: r.date, month: monthOf(r.date), at: num(r.at), walletId: String(r.walletId), amount: round2(num(r.amount)), note: r.note || '' };
    }).filter(Boolean);
    const walletTransfers = (data.walletTransfers || []).map(r => {
      if (!validDate(r.date)) { warn('A wallet transfer has no valid date and was skipped.'); return null; }
      // An account of the other person's arrives with no ID: all that's known is its currency.
      const side = (id, name, cur) => walletById[id] || (id ? null : { id: '', name: name || 'Private account', currency: cur === 'MYR' ? 'MYR' : 'AUD', owner: '' });
      const from = side(r.fromId, r.fromName, r.fromCur);
      const to = side(r.toId, r.toName, r.toCur);
      if (!from || !to || from === to) { warn('A wallet transfer on ' + r.date + ' uses an account that no longer exists and was skipped.'); return null; }
      return Object.assign(walletTransfer(from.currency, to.currency, r, S.general.exchangeRate), {
        id: r.id, date: r.date, month: monthOf(r.date), at: num(r.at), from, to, note: r.note || '',
      });
    }).filter(Boolean).sort(byDate);
    // Same day: in the order they were recorded. Rows with no time (typed into the Sheet): transfers first.
    const eventOrder = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.at - b.at || a.rank - b.rank);
    /** A bank account's records: everything that makes up its Accounts page balance, for that person (or both, if shared). */
    function ledgerEvents(w) {
      // The account's own history from the Accounts page (ledgers[…].items), so both show the same money.
      const L = ledgers[w.owner === SHARED ? ALL : w.owner][w.linked];
      const events = (L ? L.items : []).map(i => ({ kind: i.kind, id: i.id, date: i.date, month: monthOf(i.date), title: i.what, note: i.note || '', change: i.amount }));
      let running = 0;
      events.sort(byDate).forEach(e => {
        running += e.change;
        e.balance = round2(running);
      });
      return events;
    }
    wallets.forEach(w => {
      if (w.linked) {
        w.events = ledgerEvents(w);
        w.balance = round2(ledgers[w.owner === SHARED ? ALL : w.owner][w.linked].balance);
        w.shown = w.balance;
        w.checked = '';
        return;
      }
      const events = walletChecks.filter(c => c.walletId === w.id)
        .map(c => ({ kind: 'walletChecks', id: c.id, date: c.date, month: c.month, at: c.at, rank: 1, set: w.debt ? -c.amount : c.amount, note: c.note }));
      walletTransfers.forEach(t => {
        const base = { kind: 'walletTransfers', id: t.id, date: t.date, month: t.month, at: t.at, rank: 0, transfer: t, note: t.note };
        if (t.from === w) events.push(Object.assign({ delta: -t.left }, base));
        if (t.to === w) events.push(Object.assign({ delta: t.received }, base));
      });
      // Income and interest paid straight into this account, and expenses paid from it, in its own currency.
      const inWallet = x => (w.currency === 'MYR' ? (x.myr !== null ? x.myr : round2(x.aud * (x.fxRate || S.general.exchangeRate))) : x.aud);
      const personName = c => (c === SHARED ? 'Shared' : (byCode[c] || {}).name || c || '');
      [['income', income, 1], ['interest', interest, 1], ['expenses', expenses, -1]].forEach(([kind, list, sign]) => list.forEach(r => {
        if (!r.wallet || r.wallet.walletId !== w.id) return;
        const title = kind === 'income' ? r.note || 'Income' : kind === 'interest' ? 'Interest' : r.description || r.category;
        const note = kind === 'interest' ? r.note : kind === 'income' ? personName(r.person) : (r.description ? r.category + ' · ' : '') + personName(r.person);
        events.push({ kind, id: r.id, date: r.date, month: r.month, at: r.wallet.at, rank: 0, delta: sign * inWallet(r.wallet), title, note });
      }));
      events.sort(eventOrder);
      let running = w.start;
      w.checked = w.date;
      events.forEach(e => {
        const before = running;
        running = e.kind === 'walletChecks' ? e.set : round2(running + e.delta);
        e.change = round2(running - before);
        e.balance = running;
        if (e.kind === 'walletChecks') w.checked = e.date;
      });
      w.events = events;
      w.balance = running; // negative when money is owed
      w.shown = w.debt ? -running : running;
    });
    const fxRate = S.general.exchangeRate;
    const inAUD = w => (w.currency === 'MYR' ? (fxRate ? w.balance / fxRate : 0) : w.balance);
    const walletTotals = {};
    keys.forEach(k => {
      const open = wallets.filter(w => !w.closed && (k === ALL || w.owner === k || w.owner === SHARED));
      const moved = walletTransfers.filter(t => k === ALL || [t.from.owner, t.to.owner].some(o => o === k || o === SHARED));
      const net = sum(open.map(inAUD));
      const toMY = moved.filter(t => t.cross && t.from.currency === 'AUD');
      const toAU = moved.filter(t => t.cross && t.from.currency === 'MYR');
      walletTotals[k] = {
        count: open.length, net, netMYR: net * fxRate,
        aud: sum(open.filter(w => w.currency === 'AUD').map(w => w.balance)),
        myr: sum(open.filter(w => w.currency === 'MYR').map(w => w.balance)),
        debts: -sum(open.filter(w => w.debt).map(inAUD)),
        toMY: { count: toMY.length, sent: sum(toMY.map(t => t.left)), received: sum(toMY.map(t => t.received)) },
        toAU: { count: toAU.length, sent: sum(toAU.map(t => t.left)), received: sum(toAU.map(t => t.received)) },
        feesAUD: sum(moved.map(t => t.feeAUD)),
      };
    });

    // --- end-of-year tax estimate ---
    const currentFY = fyOf(today);
    const estimates = {};
    Object.keys(fyTotals).forEach(fy => {
      estimates[fy] = {};
      codes.forEach(c => {
        const t = fyTotals[fy].by[c];
        const extra = (fyTotals[fy].interest[c] || 0) + (t.otherTaxable || 0); // interest + taxable other income
        if (!t.count && !extra) return;
        const p = byCode[c];
        const est = annualTax(t.gross + extra, fy, p, S, warn);
        const e = { gross: t.gross, interest: fyTotals[fy].interest[c] || 0, otherTaxable: t.otherTaxable || 0, withheld: t.tax, est, refund: est ? round2(t.tax - est.total) : null, projection: null };
        if (fy === currentFY && est && t.count) {
          // Project the year at the pace so far, counted from the person's first pay week.
          const first = income.find(r => r.person === c && r.fy === fy).date;
          const from = addDays(first, -6) > fyStartDate(fy) ? addDays(first, -6) : fyStartDate(fy);
          const elapsed = daysBetween(from, today) + 1;
          const span = daysBetween(from, fyEndDate(fy)) + 1;
          if (elapsed >= 28 && span > elapsed) {
            const factor = span / elapsed;
            const pe = annualTax(t.gross * factor + extra, fy, p, S, warn);
            e.projection = { gross: t.gross * factor, withheld: t.tax * factor, est: pe, refund: round2(t.tax * factor - pe.total) };
          }
        }
        estimates[fy][c] = e;
      });
    });

    // --- lists for filters ---
    const monthSet = {};
    const fySet = {};
    monthSet[monthOf(today)] = true;
    fySet[currentFY] = true;
    [income, expenses, adjustments, interest, paybacks].forEach(list => list.forEach(r => { monthSet[monthOf(r.date)] = true; fySet[fyOf(r.date)] = true; }));
    [wallets, walletChecks, walletTransfers].forEach(list => list.forEach(r => { if (r.date) monthSet[monthOf(r.date)] = true; }));

    return {
      today, currentFY,
      general: S.general,
      people: S.people, codes, keys, funds: S.funds, fundNames, categories: S.categories,
      accounts: accountNames, ledgers, accountFunds: accountNames.reduce((o, a) => { o[a] = heldIn(a); return o; }, {}),
      allocations: S.allocations,
      currentAllocation: allocationFor(today, S.allocations), // the version for everyone (as before)
      currentAllocationBy: codes.reduce((o, c) => { o[c] = allocationFor(today, S.allocations, c); return o; }, {}),
      income, expenses, adjustments, interest, paybacks, split, bills: billsOf(data.bills, codes),
      viewer, wallets, walletTransfers, walletTotals,
      weekly: Object.keys(weekly).sort().map(k => weekly[k]),
      monthly, fyTotals, catByMonth, balances, estimates,
      months: Object.keys(monthSet).sort(),
      fys: Object.keys(fySet).sort(),
      warnings,
    };
  }

  /** Bills & subscriptions, tidied: active ones by due date first, then finished ones. */
  function billsOf(list, codes) {
    return (list || []).filter(b => b && validDate(b.date) && String(b.title || '').trim()).map(b => {
      const person = b.person === SHARED || codes.indexOf(b.person) >= 0 ? b.person : SHARED;
      const repeat = BILL_REPEATS[b.repeat] ? b.repeat : 'none';
      const amount = round2(num(b.amount));
      return {
        id: String(b.id), date: b.date, title: String(b.title).trim(), amount, person, paidBy: codes.indexOf(b.paidBy) >= 0 ? b.paidBy : '',
        category: b.category || '', splitPct: isBlank(b.splitPct) ? '' : pct(b.splitPct), repeat, day: num(b.day) || +b.date.slice(8, 10),
        before: Math.max(0, Math.min(30, Math.floor(num(b.before)))), hour: isBlank(b.hour) ? 9 : Math.max(0, Math.min(23, Math.floor(num(b.hour)))),
        auto: b.auto === 'Yes' ? 'Yes' : '', done: b.done === 'Yes' ? 'Yes' : '', lastPaid: validDate(b.lastPaid) ? b.lastPaid : '', note: b.note || '',
        currency: b.currency === 'MYR' ? 'MYR' : '', fxAmount: b.currency === 'MYR' ? num(b.fxAmount) : '', fxRate: b.currency === 'MYR' ? num(b.fxRate) : '',
        perMonth: round2(amount * BILL_REPEATS[repeat].perMonth),
      };
    }).sort((a, b) => (a.done !== b.done ? (a.done ? 1 : -1) : a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }

  /**
   * One month for one person (or ALL), as the Home page and the Home Screen widgets show it:
   * money in (net pay + interest), spent, left, and the everyday budget (this month's pay put into the
   * Everyday Account's funds, and what was spent from them).
   */
  function monthSummary(M, k, m) {
    const mb = M.monthly[m];
    const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
    const spent = mb ? mb.spend[k] || 0 : 0;
    const income = mb && mb.by[k] ? mb.by[k].net + (mb.interest[k] || 0) : 0;
    const account = {};
    M.funds.forEach(f => { account[f.name] = f.account; });
    let funds = M.fundNames.filter(f => account[f] === 'Everyday Account');
    if (!funds.length) funds = M.fundNames.indexOf('Living Expenses') >= 0 ? ['Living Expenses'] : M.fundNames.slice(0, 1);
    let budget = mb && mb.by[k] ? sum(funds, f => mb.by[k].alloc[f] || 0) : 0;
    // On the monthly plan (from the plan's first month), this month's everyday money is last month's Living share of
    // the pays (moved into the Everyday Account by the top-up), not this month's.
    const mine = r => r.isPay && planOf(r.person) && m >= planMonth(r.person) && (k === ALL || r.person === k);
    const share = r => sum(funds, f => r.alloc[f] || 0);
    budget += sum(M.income.filter(r => mine(r) && r.month === addMonths(m, -1)), share) - sum(M.income.filter(r => mine(r) && r.month === m), share);
    const used = sum(M.expenses.filter(r => r.month === m && funds.indexOf(r.fund) >= 0), r => (k === ALL ? r.amount : r.shares[k] || 0));
    return {
      income, spent, left: income - spent,
      budget: { funds, budget, spent: used, left: budget - used, used: budget > 0 ? used / budget : (used > 0 ? 1 : 0) },
    };
  }

  /** The Everyday Account's funds (Living Expenses), as monthSummary uses them. */
  function everydayFunds(M) {
    const funds = M.funds.filter(f => f.account === 'Everyday Account').map(f => f.name);
    return funds.length ? funds : M.fundNames.indexOf('Living Expenses') >= 0 ? ['Living Expenses'] : M.fundNames.slice(0, 1);
  }

  /**
   * The monthly plan's Everyday top-up for one person in month `m` (from the plan's first month), as of today:
   * - budget: the month's everyday budget = the Living share of last month's pays (as monthSummary shows it);
   * - spent: this month's everyday spending so far (their share), which the budget already paid for;
   * - predicted: what should be in the Everyday Account now, from what's recorded: the Everyday funds' balance less
   *   the Living share of plan pays not moved yet (that money is still in Self Saving: plan pays from the month of
   *   the last top-up on);
   * - topUp: how much to move from Self Saving so the Everyday Account holds the rest of the budget (budget - spent).
   * topUpEntries(t, actual) works the same out from the amount actually in the account.
   */
  function everydayTopUp(M, k, m) {
    const plan = planOf(k);
    if (!plan || m < planMonth(k)) return null;
    const prev = addMonths(m, -1);
    const upto = M.today < m + '-01' ? m + '-01' : M.today > m + '-31' ? m + '-31' : M.today;
    const funds = everydayFunds(M);
    const inF = f => funds.indexOf(f) >= 0;
    const start = M.general.startDate;
    const share = r => sum(funds.map(f => r.alloc[f] || 0));
    const isTopUp = r => r.person === k && String(r.note).indexOf(TOP_UP_NOTE) === 0;
    const pays = M.income.filter(r => r.person === k && r.isPay && r.month === prev);
    const budget = round2(sum(pays.map(share)));
    const spent = round2(sum(M.expenses.filter(r => r.month === m && r.date <= upto && inF(r.fund)).map(r => r.shares[k] || 0)));
    const book = sum(M.income.filter(r => r.person === k && r.date >= start && r.date <= upto).map(share))
      + sum(M.adjustments.filter(r => r.person === k && r.date >= start && r.date <= upto).map(r => (inF(r.toFund) ? r.amount : 0) - (inF(r.fromFund) ? r.amount : 0)))
      - sum(M.expenses.filter(r => r.date >= start && r.date <= upto && inF(r.fund)).map(r => r.shares[k] || 0));
    const last = M.adjustments.filter(r => isTopUp(r) && r.month < m).map(r => r.month).sort().pop() || planMonth(k);
    const planShare = from => sum(M.income.filter(r => r.person === k && onPlan(r) && r.month >= from && r.date <= upto).map(share));
    const waiting = planShare(last); // plan pays' Living share still in Self Saving
    const after = planShare(m); // this month's: stays in Self Saving until next month's top-up
    // Budget a top-up left in Self Saving (firstMove), less what was moved across since: not in the Everyday Account.
    const heldIn = ym => Math.max(0, round2(sum(M.adjustments.filter(r => isTopUp(r) && r.month === ym && r.date <= upto).map(r => keptBy(r) - restBy(r)))));
    const held = last < m ? heldIn(last) : 0;
    const predicted = round2(book - waiting - held);
    const done = M.adjustments.find(r => isTopUp(r) && r.month === m) || null;
    // After this month's top-up: what's in the Everyday Account now, and the budget still waiting in Self Saving.
    const rest = done ? heldIn(m) : 0;
    const now = done ? round2(book - after - rest) : predicted;
    return { person: k, month: m, prev, from: plan.from, payAccount: plan.payAccount, funds, pays, budget, spent, book: round2(book), waiting: round2(waiting),
      after: round2(after), held, predicted, leftover: predicted, topUp: round2(budget - spent - predicted), done,
      firstMove: isBlank(plan.firstMove) ? null : num(plan.firstMove), lowAt: isBlank(plan.lowAt) ? null : num(plan.lowAt), rest, now };
  }

  /**
   * The top-up from the amount actually in the Everyday Account now (`actual`, default: the predicted one):
   * topUp = budget - spent - actual (negative: that much can go back to Self Saving);
   * missing = predicted - actual: spent but not recorded (negative: money in the account that isn't recorded);
   * keep = what moves from Living Expenses to Savings in the book (negative: Savings to Living Expenses), so that
   * afterwards the book's Everyday money is exactly what's in the account (plus this month's plan pays, still in
   * Self Saving). On the 1st that's the leftover: last month's unspent everyday money is kept as savings.
   */
  function topUpEntries(t, actual) {
    const a = round2(actual === '' || actual === null || actual === undefined || isNaN(Number(actual)) ? t.predicted : Number(actual));
    const missing = round2(t.predicted - a);
    const left = round2(t.budget - t.spent); // the rest of the month's budget
    // firstMove: the account gets only up to that much now (never less than what's there; never more than the budget).
    const into = t.firstMove === null || a >= left ? left : Math.max(a, Math.min(t.firstMove, left));
    return { actual: a, topUp: round2(into - a), held: round2(left - into), missing, keep: round2(t.book - missing - (left + t.after)) };
  }

  return {
    MONTHLY_PLAN, planOf, planMonth, onPlan, everydayFunds, everydayTopUp, topUpEntries, TOP_UP_NOTE, PLAN_WEEKLY_FUNDS, MONTH_MOVE_NOTE,
    compute, monthSummary, settingsOf, jointAccount, interestFundIn, fundRef, accountTags, tagNote, withhold, annualTax, autoScale, scaleFor, walletTransfer, walletMonth, WALLET_TYPES, FEE_CATEGORY,
    tdOf, tdNote, tdMaturity, tdInterest, tdTermText,
    BILL_REPEATS, billsOf, billAud, billNext, billStatus, billExpense, billPaid, daysBetween,
    fyOf, fyMonths, fyName, normFy, monthOf, weekStart, addDays, addMonths, monthRange, todayISO,
    isBlank, num, pct, round2,
    ALL, SHARED, RESIDENT, FOREIGN, WHM,
  };
}

const Engine = TrackerEngine();
