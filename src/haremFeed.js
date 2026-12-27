const EventEmitter = require("events");
const { io: ioClient } = require("socket.io-client");
const { sanitizeObject } = require("./security");
const { calculateAll } = require("./calculator");
const config = require("./config");

const PRIMARY_URL = "https://socket.haremaltin.com:443";
const BACKUP_URL = "wss://hrmsocketonly.haremaltin.com:443";
const BINANCE_WS_URL = "wss://stream.binance.com:9443/stream?streams=paxgusdt@bookTicker/usdttry@bookTicker";
const STALE_THRESHOLD_MS = 25000; // 25 seconds of silence deemed stale
const ALTINKAYNAK_POLL_MS = 10000; // Live Kapalicarsi dealer rates every 10s
const TRUNCGIL_POLL_MS = 40000;
const GOLD_API_POLL_MS = 18000;
const BINANCE_THROTTLE_MS = 1500;

const BROWSER_HEADERS = {
  Origin: "https://www.haremaltin.com",
  Referer: "https://www.haremaltin.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
};

function parseTurkishNum(val) {
  if (val === null || val === undefined) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  let s = String(val).trim();
  if (!s) return 0;
  // Turkish format: thousands '.' and decimal ',' (e.g. "6.074.847", "51,430", "6.072")
  if (s.includes(",")) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else {
    const dotParts = s.split(".");
    if (dotParts.length > 2 || (dotParts.length === 2 && dotParts[1].length === 3)) {
      s = s.replace(/\./g, "");
    }
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function parseChangePct(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? Number(val.toFixed(2)) : null;
  const cleaned = String(val).replace(/%/g, "").replace(/,/g, ".").trim();
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

class HaremFeedManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.primaryUrl = options.primaryUrl || PRIMARY_URL;
    this.backupUrl = options.backupUrl || BACKUP_URL;
    this.autoConnect = options.autoConnect !== false;

    this.sourceMode = "auto"; // "auto" | "primary" | "backup" | "emergency"
    this.activeSource = "primary"; // "primary" | "backup" | "emergency"

    this.primaryConnected = false;
    this.backupConnected = false;
    this.httpFallbackActive = false;
    this.binanceWsActive = false;
    this.lastPrimaryPacketTime = Date.now();
    this.lastBackupPacketTime = Date.now();
    this.lastBinancePacketTime = 0;
    this.lastAltinkaynakTime = 0;
    this.lastBroadcastTime = Date.now();
    this._lastErrLog = 0;
    this._closed = false;

    // Reference anchor from Truncgil + Gold-API for delta-anchored Binance ticks
    this.refAnchor = {
      gramAlis: 0,
      gramSatis: 0,
      usdAlis: 0,
      usdSatis: 0,
      onsAlis: 0,
      onsSatis: 0,
      paxgAtGramRef: 0,
      usdtTryAtRef: 0,
      paxgAtOnsRef: 0,
      needsGramSync: false,
      needsOnsSync: false
    };
    this.binanceState = {
      paxgMid: 0,
      usdtTryMid: 0,
      lastEmittedKey: "",
      lastEmitTime: 0,
      reconnectDelay: 3000
    };

    this.marketState = config.getDefaultMarketState();
    this.latestCalculated = calculateAll(this.marketState, this.activeSource, config.getBullionsConfig());

    this.primarySocket = null;
    this.backupSocket = null;
    this.binanceWs = null;
    this.watchdogInterval = null;
    this.httpFallbackInterval = null;
    this.truncgilInterval = null;
    this.goldApiInterval = null;
    this.bootFallbackTimeout = null;
    this.binanceReconnectTimer = null;
    this.binanceThrottleTimer = null;

    if (this.autoConnect) {
      this.initSockets();
      this.startWatchdog();
      this.startHttpFallback();
      this.startBinanceWs();
    }
  }

  initSockets() {
    // Primary Socket with long backoff for Cloudflare-blocked hosts
    this.primarySocket = ioClient(this.primaryUrl, {
      transports: ["polling", "websocket"],
      extraHeaders: BROWSER_HEADERS,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 10000,
      reconnectionDelayMax: 300000,
      randomizationFactor: 0.4,
      timeout: 10000
    });

    this.primarySocket.on("connect", () => {
      this.primaryConnected = true;
      this.lastPrimaryPacketTime = Date.now();
      console.log("[HAREM FEED] Connected to Primary Harem Socket!");
      if (this.sourceMode === "auto") {
        const prevSource = this.activeSource;
        this.activeSource = "primary";
        if (prevSource !== "primary") {
          this.emit("source_change", {
            activeSource: "primary",
            sourceMode: this.sourceMode,
            reason: "Primary socket reconnected"
          });
        }
      }
      this.emitStatus();
      this.recalculateAndBroadcast();
    });

    this.primarySocket.on("disconnect", (reason) => {
      this.primaryConnected = false;
      console.warn("[HAREM FEED] Primary socket disconnected:", reason);
      this.evaluateFailover();
    });

    this.primarySocket.on("connect_error", (err) => {
      this.primaryConnected = false;
      if (Date.now() - this._lastErrLog > 60000) {
        this._lastErrLog = Date.now();
        console.warn("[HAREM FEED] Primary connect_error:", err?.message || err);
      }
      this.evaluateFailover();
    });

    this.primarySocket.on("error", (err) => {
      this.primaryConnected = false;
      if (Date.now() - this._lastErrLog > 60000) {
        this._lastErrLog = Date.now();
        console.warn("[HAREM FEED] Primary socket error:", err?.message || err);
      }
      this.evaluateFailover();
    });

    this.primarySocket.on("price_changed", (payload) => {
      this.handleIncomingMarketData(payload, "primary");
    });

    // Backup Socket with long backoff
    this.backupSocket = ioClient(this.backupUrl, {
      transports: ["polling", "websocket"],
      extraHeaders: BROWSER_HEADERS,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 15000,
      reconnectionDelayMax: 300000,
      randomizationFactor: 0.4,
      timeout: 10000
    });

    this.backupSocket.on("connect", () => {
      this.backupConnected = true;
      this.lastBackupPacketTime = Date.now();
      console.log("[HAREM FEED] Connected to Backup Harem Socket (hrmsocketonly)!");
      this.evaluateFailover();
    });

    this.backupSocket.on("disconnect", (reason) => {
      this.backupConnected = false;
      console.warn("[HAREM FEED] Backup socket disconnected:", reason);
      this.evaluateFailover();
    });

    this.backupSocket.on("connect_error", (err) => {
      this.backupConnected = false;
      if (Date.now() - this._lastErrLog > 60000) {
        this._lastErrLog = Date.now();
        console.warn("[HAREM FEED] Backup connect_error:", err?.message || err);
      }
      this.evaluateFailover();
    });

    this.backupSocket.on("error", (err) => {
      this.backupConnected = false;
      if (Date.now() - this._lastErrLog > 60000) {
        this._lastErrLog = Date.now();
        console.warn("[HAREM FEED] Backup socket error:", err?.message || err);
      }
      this.evaluateFailover();
    });

    this.backupSocket.on("price_changed", (payload) => {
      this.handleIncomingMarketData(payload, "backup");
    });
  }

  startWatchdog() {
    if (this.watchdogInterval) clearInterval(this.watchdogInterval);
    this.watchdogInterval = setInterval(() => {
      this.evaluateFailover();
    }, 4000);
    if (this.watchdogInterval.unref) this.watchdogInterval.unref();
  }

  startHttpFallback() {
    if (this.bootFallbackTimeout) {
      clearTimeout(this.bootFallbackTimeout);
      this.bootFallbackTimeout = null;
    }
    if (this.altinkaynakInterval) clearInterval(this.altinkaynakInterval);
    if (this.truncgilInterval) clearInterval(this.truncgilInterval);
    if (this.goldApiInterval) clearInterval(this.goldApiInterval);
    if (this.httpFallbackInterval) {
      clearInterval(this.httpFallbackInterval);
      this.httpFallbackInterval = null;
    }

    // Immediate startup fetch so clients don't flash to emergency baseline
    if (!this.isPrimaryHealthy()) {
      this.pollHttpFallback();
    }

    this.altinkaynakInterval = setInterval(() => {
      if (!this.isPrimaryHealthy()) {
        this.pollAltinkaynak();
      } else {
        this.httpFallbackActive = false;
      }
    }, ALTINKAYNAK_POLL_MS);
    if (this.altinkaynakInterval.unref) this.altinkaynakInterval.unref();

    this.truncgilInterval = setInterval(() => {
      if (!this.isPrimaryHealthy()) {
        this.pollTruncgil();
      }
    }, TRUNCGIL_POLL_MS);
    if (this.truncgilInterval.unref) this.truncgilInterval.unref();

    this.goldApiInterval = setInterval(() => {
      if (!this.isPrimaryHealthy()) {
        this.pollGoldApi();
      }
    }, GOLD_API_POLL_MS);
    if (this.goldApiInterval.unref) this.goldApiInterval.unref();
  }

  async pollAltinkaynak() {
    if (this._closed) return;
    if (this.sourceMode !== "auto" && this.sourceMode !== "backup") return;
    try {
      const [gRes, cRes] = await Promise.all([
        fetch("https://static.altinkaynak.com/Gold", {
          headers: { "User-Agent": BROWSER_HEADERS["User-Agent"] },
          signal: AbortSignal.timeout(7000)
        }),
        fetch("https://static.altinkaynak.com/Currency", {
          headers: { "User-Agent": BROWSER_HEADERS["User-Agent"] },
          signal: AbortSignal.timeout(7000)
        })
      ]);
      if (this._closed || !gRes.ok || !cRes.ok) return;
      const [goldArr, currArr] = await Promise.all([gRes.json(), cRes.json()]);
      if (this._closed || !Array.isArray(goldArr) || !Array.isArray(currArr)) return;

      const byCode = (arr, code) => arr.find((x) => x && x.Kod === code);
      const ch1kg = byCode(goldArr, "CH1KG");
      const ch = byCode(goldArr, "CH");
      const hh = byCode(goldArr, "HH");
      const usd = byCode(currArr, "USD");
      if (!usd) return;

      const uAlis = parseTurkishNum(usd.Alis);
      const uSatis = parseTurkishNum(usd.Satis);
      if (!(uAlis > 0 && uSatis > 0)) return;

      let gAlis = 0, gSatis = 0;
      if (ch1kg && parseTurkishNum(ch1kg.Satis) > 100000) {
        gAlis = Number((parseTurkishNum(ch1kg.Alis) / 1000).toFixed(2));
        gSatis = Number((parseTurkishNum(ch1kg.Satis) / 1000).toFixed(2));
      } else if (ch && parseTurkishNum(ch.Satis) > 100) {
        gAlis = parseTurkishNum(ch.Alis);
        gSatis = parseTurkishNum(ch.Satis);
      } else if (hh && parseTurkishNum(hh.Satis) > 100) {
        gAlis = parseTurkishNum(hh.Alis);
        gSatis = parseTurkishNum(hh.Satis);
      }
      if (!(gAlis > 0 && gSatis > 0)) return;

      const hAlis = hh && parseTurkishNum(hh.Alis) > 100 ? parseTurkishNum(hh.Alis) : gAlis;
      const hSatis = hh && parseTurkishNum(hh.Satis) > 100 ? parseTurkishNum(hh.Satis) : gSatis;

      const prevGoldChg = this.marketState.KULCEALTIN?.changePct ?? this.marketState.ALTIN?.changePct ?? null;
      const prevUsdChg = this.marketState.USDTRY?.changePct ?? null;
      const prevKgChg = this.marketState.USDKG?.changePct ?? null;

      const mapped = {
        ALTIN: { alis: hAlis, satis: hSatis, ...(prevGoldChg !== null ? { changePct: prevGoldChg } : {}) },
        KULCEALTIN: { alis: gAlis, satis: gSatis, ...(prevGoldChg !== null ? { changePct: prevGoldChg } : {}) },
        USDTRY: { alis: uAlis, satis: uSatis, ...(prevUsdChg !== null ? { changePct: prevUsdChg } : {}) },
        USDKG: {
          alis: Math.round((gAlis / uAlis) * 1000),
          satis: Math.round((gSatis / uAlis) * 1000),
          ...(prevKgChg !== null ? { changePct: prevKgChg } : {})
        }
      };

      for (const [akCode, stKey] of [["EUR", "EURTRY"], ["GBP", "GBPTRY"], ["SAR", "SARTRY"], ["AED", "AEDTRY"], ["KWD", "KWDTRY"]]) {
        const item = byCode(currArr, akCode);
        if (item) {
          const a = parseTurkishNum(item.Alis), s = parseTurkishNum(item.Satis);
          if (a > 0 && s > 0) mapped[stKey] = { alis: a, satis: s };
        }
      }

      this.refAnchor.gramAlis = gAlis;
      this.refAnchor.gramSatis = gSatis;
      this.refAnchor.usdAlis = uAlis;
      this.refAnchor.usdSatis = uSatis;
      if (this.binanceState.paxgMid > 0 && this.binanceState.usdtTryMid > 0) {
        this.refAnchor.paxgAtGramRef = this.binanceState.paxgMid;
        this.refAnchor.usdtTryAtRef = this.binanceState.usdtTryMid;
        this.refAnchor.needsGramSync = false;
      } else {
        this.refAnchor.needsGramSync = true;
      }

      this.lastAltinkaynakTime = Date.now();
      const wasActive = this.httpFallbackActive;
      this.httpFallbackActive = true;
      this.handleIncomingMarketData({ data: mapped }, "backup");
      if (!wasActive) this.emitStatus();
    } catch (err) {
      if (!this._closed && Date.now() - this._lastErrLog > 60000) {
        this._lastErrLog = Date.now();
        console.warn("[HAREM FEED] Altinkaynak poll failed:", err?.message || err);
      }
    }
  }

  async pollTruncgil() {
    if (this._closed) return;
    if (this.sourceMode !== "auto" && this.sourceMode !== "backup") return;
    try {
      const res = await fetch("https://finans.truncgil.com/v4/today.json", {
        headers: { "User-Agent": BROWSER_HEADERS["User-Agent"] },
        signal: AbortSignal.timeout(8000)
      });
      if (this._closed || !res.ok) return;
      const tr = await res.json();
      if (this._closed || !tr || typeof tr !== "object") return;

      const gold = tr.GRA || tr.HAS;
      const goldChg = parseChangePct(gold?.Change);
      const usdChg = parseChangePct(tr.USD?.Change);
      let usdKgChg = null;
      if (goldChg !== null && usdChg !== null) {
        usdKgChg = Number((((1 + goldChg / 100) / (1 + usdChg / 100) - 1) * 100).toFixed(2));
      } else if (goldChg !== null) {
        usdKgChg = goldChg;
      }

      // If live Altinkaynak Kapalicarsi feed succeeded recently, only refresh daily % change from Truncgil
      const altinkaynakFresh = Date.now() - this.lastAltinkaynakTime < 35000;
      if (altinkaynakFresh) {
        const chgPatch = {};
        if (goldChg !== null && this.marketState.KULCEALTIN) {
          chgPatch.KULCEALTIN = { ...this.marketState.KULCEALTIN, changePct: goldChg };
          if (this.marketState.ALTIN) chgPatch.ALTIN = { ...this.marketState.ALTIN, changePct: goldChg };
        }
        if (usdChg !== null && this.marketState.USDTRY) {
          chgPatch.USDTRY = { ...this.marketState.USDTRY, changePct: usdChg };
        }
        if (usdKgChg !== null && this.marketState.USDKG) {
          chgPatch.USDKG = { ...this.marketState.USDKG, changePct: usdKgChg };
          if (this.marketState.ONS) chgPatch.ONS = { ...this.marketState.ONS, changePct: usdKgChg };
        }
        if (Object.keys(chgPatch).length > 0) {
          this.handleIncomingMarketData({ data: chgPatch }, "backup");
        }
        return;
      }

      const mapped = {};
      let ok = false;

      if (gold && Number(gold.Buying) > 0 && Number(gold.Selling) > 0) {
        const gAlis = Number(gold.Buying);
        const gSatis = Number(gold.Selling);
        mapped.ALTIN = { alis: gAlis, satis: gSatis, ...(goldChg !== null ? { changePct: goldChg } : {}) };
        mapped.KULCEALTIN = { alis: gAlis, satis: gSatis, ...(goldChg !== null ? { changePct: goldChg } : {}) };
        this.refAnchor.gramAlis = gAlis;
        this.refAnchor.gramSatis = gSatis;
        ok = true;
      }

      if (tr.USD && Number(tr.USD.Buying) > 0 && Number(tr.USD.Selling) > 0) {
        const uAlis = Number(tr.USD.Buying);
        const uSatis = Number(tr.USD.Selling);
        mapped.USDTRY = { alis: uAlis, satis: uSatis, ...(usdChg !== null ? { changePct: usdChg } : {}) };
        this.refAnchor.usdAlis = uAlis;
        this.refAnchor.usdSatis = uSatis;
      }
      if (tr.EUR && Number(tr.EUR.Buying) > 0) mapped.EURTRY = { alis: Number(tr.EUR.Buying), satis: Number(tr.EUR.Selling) };
      if (tr.GBP && Number(tr.GBP.Buying) > 0) mapped.GBPTRY = { alis: Number(tr.GBP.Buying), satis: Number(tr.GBP.Selling) };
      if (tr.SAR && Number(tr.SAR.Buying) > 0) mapped.SARTRY = { alis: Number(tr.SAR.Buying), satis: Number(tr.SAR.Selling) };
      if (tr.AED && Number(tr.AED.Buying) > 0) mapped.AEDTRY = { alis: Number(tr.AED.Buying), satis: Number(tr.AED.Selling) };
      if (tr.KWD && Number(tr.KWD.Buying) > 0) mapped.KWDTRY = { alis: Number(tr.KWD.Buying), satis: Number(tr.KWD.Selling) };

      if (mapped.ALTIN && mapped.USDTRY && mapped.USDTRY.alis > 0) {
        mapped.USDKG = {
          alis: Math.round((mapped.ALTIN.alis / mapped.USDTRY.alis) * 1000),
          satis: Math.round((mapped.ALTIN.satis / mapped.USDTRY.alis) * 1000),
          ...(usdKgChg !== null ? { changePct: usdKgChg } : {})
        };
        if (usdKgChg !== null && this.marketState.ONS) {
          mapped.ONS = { ...this.marketState.ONS, changePct: usdKgChg };
        }
      }

      if (ok && Object.keys(mapped).length > 0) {
        if (this.binanceState.paxgMid > 0 && this.binanceState.usdtTryMid > 0) {
          this.refAnchor.paxgAtGramRef = this.binanceState.paxgMid;
          this.refAnchor.usdtTryAtRef = this.binanceState.usdtTryMid;
          this.refAnchor.needsGramSync = false;
        } else {
          this.refAnchor.needsGramSync = true;
        }
        const wasActive = this.httpFallbackActive;
        this.httpFallbackActive = true;
        this.handleIncomingMarketData({ data: mapped }, "backup");
        if (!wasActive) this.emitStatus();
      }
    } catch (err) {
      if (!this._closed && Date.now() - this._lastErrLog > 60000) {
        this._lastErrLog = Date.now();
        console.warn("[HAREM FEED] Truncgil poll failed:", err?.message || err);
      }
    }
  }

  async pollGoldApi() {
    if (this._closed) return;
    if (this.sourceMode !== "auto" && this.sourceMode !== "backup") return;
    try {
      const res = await fetch("https://api.gold-api.com/price/XAU", {
        headers: { "User-Agent": BROWSER_HEADERS["User-Agent"] },
        signal: AbortSignal.timeout(8000)
      });
      if (this._closed || !res.ok) return;
      const xau = await res.json();
      if (this._closed || !xau || !(Number(xau.price) > 0)) return;

      const p = Number(xau.price);
      const onsAlis = Number(p.toFixed(2));
      const onsSatis = Number((p + 0.4).toFixed(2));
      this.refAnchor.onsAlis = onsAlis;
      this.refAnchor.onsSatis = onsSatis;
      if (this.binanceState.paxgMid > 0) {
        this.refAnchor.paxgAtOnsRef = this.binanceState.paxgMid;
        this.refAnchor.needsOnsSync = false;
      } else {
        this.refAnchor.needsOnsSync = true;
      }

      const existingChg = this.marketState.ONS?.changePct ?? this.marketState.USDKG?.changePct ?? null;
      const mapped = {
        ONS: {
          alis: onsAlis,
          satis: onsSatis,
          ...(existingChg !== null ? { changePct: existingChg } : {})
        }
      };

      const wasActive = this.httpFallbackActive;
      this.httpFallbackActive = true;
      this.handleIncomingMarketData({ data: mapped }, "backup");
      if (!wasActive) this.emitStatus();
    } catch (err) {
      if (!this._closed && Date.now() - this._lastErrLog > 60000) {
        this._lastErrLog = Date.now();
        console.warn("[HAREM FEED] Gold-API poll failed:", err?.message || err);
      }
    }
  }

  async pollHttpFallback() {
    if (this._closed) return;
    await Promise.allSettled([this.pollAltinkaynak(), this.pollTruncgil(), this.pollGoldApi()]);
  }

  startBinanceWs() {
    if (!this.autoConnect || this._closed) return;
    if (typeof WebSocket !== "function") return;
    if (this.binanceWs) {
      try { this.binanceWs.close(); } catch (e) {}
      this.binanceWs = null;
    }

    try {
      const ws = new WebSocket(BINANCE_WS_URL);
      this.binanceWs = ws;

      ws.addEventListener("open", () => {
        if (this._closed) {
          try { ws.close(); } catch (e) {}
          return;
        }
        this.binanceState.reconnectDelay = 3000;
        this.binanceWsActive = true;
        this.lastBinancePacketTime = Date.now();
        this.emitStatus();
      });

      ws.addEventListener("message", (event) => {
        if (this._closed) return;
        this.handleBinanceMessage(event.data);
      });

      ws.addEventListener("error", () => {
        this.binanceWsActive = false;
      });

      ws.addEventListener("close", () => {
        this.binanceWsActive = false;
        if (this.binanceWs === ws) this.binanceWs = null;
        if (this._closed || !this.autoConnect) return;

        const delay = this.binanceState.reconnectDelay;
        this.binanceState.reconnectDelay = Math.min(30000, Math.round(delay * 1.8));
        if (this.binanceReconnectTimer) clearTimeout(this.binanceReconnectTimer);
        this.binanceReconnectTimer = setTimeout(() => {
          this.binanceReconnectTimer = null;
          this.startBinanceWs();
        }, delay);
        if (this.binanceReconnectTimer.unref) this.binanceReconnectTimer.unref();
      });
    } catch (err) {
      this.binanceWsActive = false;
    }
  }

  handleBinanceMessage(raw) {
    if (this._closed) return;
    let msg;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (e) {
      return;
    }
    const stream = msg?.stream || "";
    const d = msg?.data;
    if (!d) return;

    const bid = parseFloat(d.b);
    const ask = parseFloat(d.a);
    if (!(bid > 0) || !(ask > 0)) return;
    const mid = (bid + ask) / 2;

    if (stream.startsWith("paxgusdt")) {
      this.binanceState.paxgMid = mid;
    } else if (stream.startsWith("usdttry")) {
      this.binanceState.usdtTryMid = mid;
    } else {
      return;
    }

    this.lastBinancePacketTime = Date.now();
    this.binanceWsActive = true;

    const ref = this.refAnchor;
    let justSynced = false;
    if (ref.needsGramSync && this.binanceState.paxgMid > 0 && this.binanceState.usdtTryMid > 0) {
      ref.paxgAtGramRef = this.binanceState.paxgMid;
      ref.usdtTryAtRef = this.binanceState.usdtTryMid;
      ref.needsGramSync = false;
      justSynced = true;
    }
    if (ref.needsOnsSync && this.binanceState.paxgMid > 0) {
      ref.paxgAtOnsRef = this.binanceState.paxgMid;
      ref.needsOnsSync = false;
      justSynced = true;
    }
    if (justSynced) return;

    if (this.isPrimaryHealthy()) return;
    if (this.sourceMode !== "auto" && this.sourceMode !== "backup") return;
    if (!(ref.gramSatis > 0 && ref.usdAlis > 0 && ref.paxgAtGramRef > 0 && ref.usdtTryAtRef > 0)) return;

    // Throttle to ~1.5s broadcasts
    const elapsed = Date.now() - this.binanceState.lastEmitTime;
    if (elapsed >= BINANCE_THROTTLE_MS) {
      this.flushBinanceDelta();
    } else if (!this.binanceThrottleTimer) {
      this.binanceThrottleTimer = setTimeout(() => {
        this.binanceThrottleTimer = null;
        this.flushBinanceDelta();
      }, BINANCE_THROTTLE_MS - elapsed);
      if (this.binanceThrottleTimer.unref) this.binanceThrottleTimer.unref();
    }
  }

  flushBinanceDelta() {
    if (this._closed || this.isPrimaryHealthy()) return;
    if (this.sourceMode !== "auto" && this.sourceMode !== "backup") return;

    const ref = this.refAnchor;
    const bs = this.binanceState;
    if (!(ref.gramSatis > 0 && ref.usdAlis > 0 && ref.paxgAtGramRef > 0 && ref.usdtTryAtRef > 0)) return;
    if (!(bs.paxgMid > 0 && bs.usdtTryMid > 0)) return;

    const rawGramPaxgRatio = bs.paxgMid / ref.paxgAtGramRef;
    const rawUsdtRatio = bs.usdtTryMid / ref.usdtTryAtRef;
    // Clamp ratios to +/-5% safety band against bad ticks
    const gramPaxgRatio = Math.max(0.95, Math.min(1.05, rawGramPaxgRatio));
    const usdtRatio = Math.max(0.95, Math.min(1.05, rawUsdtRatio));
    const gramRatio = gramPaxgRatio * usdtRatio;

    const liveGramAlis = Number((ref.gramAlis * gramRatio).toFixed(2));
    const liveGramSatis = Number((ref.gramSatis * gramRatio).toFixed(2));
    const liveUsdAlis = Number((ref.usdAlis * usdtRatio).toFixed(4));
    const liveUsdSatis = Number((ref.usdSatis * usdtRatio).toFixed(4));
    const liveUsdKgAlis = Math.round((liveGramAlis / liveUsdAlis) * 1000);
    const liveUsdKgSatis = Math.round((liveGramSatis / liveUsdAlis) * 1000);

    const onsBasePaxg = ref.paxgAtOnsRef > 0 ? ref.paxgAtOnsRef : ref.paxgAtGramRef;
    const onsPaxgRatio = Math.max(0.95, Math.min(1.05, bs.paxgMid / onsBasePaxg));
    const liveOnsAlis = ref.onsAlis > 0 ? Number((ref.onsAlis * onsPaxgRatio).toFixed(2)) : null;
    const liveOnsSatis = ref.onsSatis > 0 ? Number((ref.onsSatis * onsPaxgRatio).toFixed(2)) : null;

    const key = `${liveGramAlis}|${liveGramSatis}|${liveUsdAlis}|${liveUsdKgSatis}|${liveOnsSatis}`;
    if (key === bs.lastEmittedKey) return;

    bs.lastEmittedKey = key;
    bs.lastEmitTime = Date.now();

    const mapped = {
      ALTIN: { alis: liveGramAlis, satis: liveGramSatis },
      KULCEALTIN: { alis: liveGramAlis, satis: liveGramSatis },
      USDTRY: { alis: liveUsdAlis, satis: liveUsdSatis },
      USDKG: { alis: liveUsdKgAlis, satis: liveUsdKgSatis }
    };
    if (liveOnsAlis !== null && liveOnsSatis !== null) {
      mapped.ONS = { alis: liveOnsAlis, satis: liveOnsSatis };
    }

    this.handleIncomingMarketData({ data: mapped }, "backup");
  }

  isPrimaryHealthy() {
    return this.primaryConnected && (Date.now() - this.lastPrimaryPacketTime <= STALE_THRESHOLD_MS);
  }

  isBackupHealthy() {
    const wsHealthy = this.backupConnected && (Date.now() - this.lastBackupPacketTime <= STALE_THRESHOLD_MS);
    const httpHealthy = this.httpFallbackActive && (Date.now() - this.lastBackupPacketTime <= 60000);
    const binanceHealthy = this.binanceWsActive && this.refAnchor.gramSatis > 0 && (Date.now() - this.lastBinancePacketTime <= 30000);
    return wsHealthy || httpHealthy || binanceHealthy;
  }

  evaluateFailover() {
    if (this.sourceMode !== "auto") return;

    let targetSource = "emergency";
    let reason = "";

    const primaryHealthy = this.isPrimaryHealthy();
    const backupHealthy = this.isBackupHealthy();

    if (primaryHealthy) {
      targetSource = "primary";
      reason = "Primary healthy and active";
    } else if (backupHealthy) {
      targetSource = "backup";
      reason = "Primary stale or disconnected, backup active";
    } else if (this.primaryConnected && (Date.now() - this.lastPrimaryPacketTime <= STALE_THRESHOLD_MS * 2)) {
      targetSource = "primary";
      reason = "Primary connected, waiting for ticks";
    } else if (this.backupConnected && (Date.now() - this.lastBackupPacketTime <= STALE_THRESHOLD_MS * 2)) {
      targetSource = "backup";
      reason = "Backup connected, waiting for ticks";
    } else {
      targetSource = "emergency";
      reason = "All live feeds unavailable or stale, activating emergency baseline";
    }

    if (this.activeSource !== targetSource) {
      const prevSource = this.activeSource;
      this.activeSource = targetSource;
      console.log(`[FAILOVER] Source switched from ${prevSource} to ${targetSource} (${reason})`);

      if (targetSource === "emergency") {
        this.triggerEmergencyBaseline();
      }

      this.emit("source_change", {
        activeSource: this.activeSource,
        sourceMode: this.sourceMode,
        reason
      });
      this.emitStatus();
      this.recalculateAndBroadcast();
    }
  }

  triggerEmergencyBaseline() {
    const baseline = config.getDefaultMarketState();
    Object.keys(baseline).forEach((k) => {
      if (!this.marketState[k]) {
        this.marketState[k] = baseline[k];
      }
    });
  }

  handleIncomingMarketData(payload, sourceName) {
    const startTime = Date.now();
    let parsedPayload = payload;
    if (typeof parsedPayload === "string") {
      try {
        parsedPayload = JSON.parse(parsedPayload);
      } catch (e) {
        return null;
      }
    }
    if (Array.isArray(parsedPayload)) {
      if (parsedPayload.length === 1 && parsedPayload[0] && typeof parsedPayload[0] === "object") {
        parsedPayload = parsedPayload[0];
      }
    }
    let rawData = parsedPayload?.data || parsedPayload?.meta || (parsedPayload && (parsedPayload.ALTIN || parsedPayload.KULCEALTIN || parsedPayload.GRAM_ALTIN || parsedPayload.GRAMALTIN) ? parsedPayload : null);
    if (typeof rawData === "string") {
      try {
        rawData = JSON.parse(rawData);
      } catch (e) {
        return null;
      }
    }
    if (Array.isArray(rawData)) {
      const dict = {};
      for (const item of rawData) {
        const key = item.code || item.name || item.id;
        if (key && typeof item === "object") {
          dict[key] = item;
        }
      }
      rawData = dict;
    }
    if (!rawData || typeof rawData !== "object") return null;

    const cleanData = sanitizeObject(rawData);
    const changedKeys = Object.keys(cleanData);
    let relevantChange = false;

    for (const key of changedKeys) {
      this.marketState[key] = {
        ...(this.marketState[key] || {}),
        ...cleanData[key]
      };
      if (
        key === "ALTIN" ||
        key === "KULCEALTIN" ||
        key === "USDTRY" ||
        key === "USDKG" ||
        key === "ONS" ||
        key === "GRAM_ALTIN" ||
        key === "GRAMALTIN" ||
        key === "EURTRY" ||
        key === "GBPTRY" ||
        key === "SARTRY" ||
        key === "AEDTRY" ||
        key === "KWDTRY"
      ) {
        relevantChange = true;
      }
    }

    if (sourceName === "primary") this.lastPrimaryPacketTime = Date.now();
    if (sourceName === "backup") this.lastBackupPacketTime = Date.now();

    // Source prioritization in auto mode with state change notification
    if (this.sourceMode === "auto") {
      let nextSource = this.activeSource;
      if (sourceName === "primary") {
        nextSource = "primary";
      } else if (sourceName === "backup" && !this.isPrimaryHealthy()) {
        nextSource = "backup";
      }

      if (nextSource !== this.activeSource) {
        const prevSource = this.activeSource;
        this.activeSource = nextSource;
        console.log(`[FAILOVER] Source switched from ${prevSource} to ${nextSource} (Live tick on ${nextSource})`);
        this.emit("source_change", {
          activeSource: this.activeSource,
          sourceMode: this.sourceMode,
          reason: `Live tick on ${nextSource}`
        });
        this.emitStatus();
      }
    }

    // In auto mode, only ticks matching the active source are processed and broadcast
    const shouldProcess = (this.sourceMode === "auto" ? this.activeSource === sourceName : this.sourceMode === sourceName);

    if (shouldProcess && relevantChange && (this.marketState.KULCEALTIN || this.marketState.ALTIN || this.marketState.GRAM_ALTIN || this.marketState.GRAMALTIN) && this.marketState.USDTRY && this.marketState.USDKG) {
      const calc = this.recalculateAndBroadcast();
      const latencyMs = Date.now() - startTime;
      if (calc) {
        calc.ingestionLatencyMs = latencyMs;
        this.emit("tick_processed", { calc, latencyMs, source: sourceName });
      }
      return calc;
    }
    return null;
  }

  injectMockData(payload, sourceName = "primary") {
    return this.handleIncomingMarketData(payload, sourceName);
  }

  recalculateAndBroadcast() {
    const bullions = config.getBullionsConfig();
    const karats = config.KARATS_CONFIG;
    const calc = calculateAll(this.marketState, this.activeSource, bullions, karats);
    if (!calc) return null;

    this.latestCalculated = calc;
    this.lastBroadcastTime = Date.now();
    this.emit("update", calc);
    return calc;
  }

  emitStatus() {
    const backupLive = this.backupConnected || this.httpFallbackActive || this.binanceWsActive;
    this.emit("status_change", {
      connected: this.primaryConnected || backupLive,
      source: this.activeSource,
      sourceMode: this.sourceMode,
      primaryConnected: this.primaryConnected,
      backupConnected: backupLive,
      httpFallbackActive: this.httpFallbackActive,
      binanceWsActive: this.binanceWsActive
    });
  }

  setSourceMode(mode) {
    if (!["auto", "primary", "backup", "emergency"].includes(mode)) {
      throw new Error("Invalid source mode. Must be auto, primary, backup, or emergency.");
    }
    this.sourceMode = mode;
    if (mode !== "auto") {
      this.activeSource = mode;
      if (mode === "emergency") {
        this.triggerEmergencyBaseline();
      }
    } else {
      this.evaluateFailover();
    }
    this.emit("source_change", {
      activeSource: this.activeSource,
      sourceMode: this.sourceMode,
      reason: `Manual override to ${mode}`
    });
    this.emitStatus();
    this.recalculateAndBroadcast();
    return { activeSource: this.activeSource, sourceMode: this.sourceMode };
  }

  getStatus() {
    const backupLive = this.backupConnected || this.httpFallbackActive || this.binanceWsActive;
    return {
      connected: this.primaryConnected || backupLive,
      activeSource: this.activeSource,
      sourceMode: this.sourceMode,
      primaryConnected: this.primaryConnected,
      backupConnected: backupLive,
      httpFallbackActive: this.httpFallbackActive,
      binanceWsActive: this.binanceWsActive,
      lastPrimaryPacketSecondsAgo: this.lastPrimaryPacketTime ? Math.floor((Date.now() - this.lastPrimaryPacketTime) / 1000) : null,
      lastBackupPacketSecondsAgo: this.lastBackupPacketTime ? Math.floor((Date.now() - this.lastBackupPacketTime) / 1000) : null,
      lastBroadcastTime: this.lastBroadcastTime
    };
  }

  start() {
    this._closed = false;
    if (!this.primarySocket && !this.backupSocket) {
      this.initSockets();
      this.startWatchdog();
      if (this.autoConnect) {
        this.startHttpFallback();
        this.startBinanceWs();
      }
    }
  }

  close() {
    this._closed = true;
    if (this.bootFallbackTimeout) {
      clearTimeout(this.bootFallbackTimeout);
      this.bootFallbackTimeout = null;
    }
    if (this.watchdogInterval) {
      clearInterval(this.watchdogInterval);
      this.watchdogInterval = null;
    }
    if (this.httpFallbackInterval) {
      clearInterval(this.httpFallbackInterval);
      this.httpFallbackInterval = null;
    }
    if (this.altinkaynakInterval) {
      clearInterval(this.altinkaynakInterval);
      this.altinkaynakInterval = null;
    }
    if (this.truncgilInterval) {
      clearInterval(this.truncgilInterval);
      this.truncgilInterval = null;
    }
    if (this.goldApiInterval) {
      clearInterval(this.goldApiInterval);
      this.goldApiInterval = null;
    }
    if (this.binanceReconnectTimer) {
      clearTimeout(this.binanceReconnectTimer);
      this.binanceReconnectTimer = null;
    }
    if (this.binanceThrottleTimer) {
      clearTimeout(this.binanceThrottleTimer);
      this.binanceThrottleTimer = null;
    }
    if (this.binanceWs) {
      try { this.binanceWs.close(); } catch (e) {}
      this.binanceWs = null;
    }
    if (this.primarySocket) {
      this.primarySocket.close();
      this.primarySocket = null;
    }
    if (this.backupSocket) {
      this.backupSocket.close();
      this.backupSocket = null;
    }
    this.primaryConnected = false;
    this.backupConnected = false;
    this.httpFallbackActive = false;
    this.binanceWsActive = false;
  }
}

module.exports = {
  HaremFeedManager,
  PRIMARY_URL,
  BACKUP_URL
};
