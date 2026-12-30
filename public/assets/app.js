/* Flea Market Finder front end - Alpine.js component. No build step, no framework. */
class ApiError extends Error {
  constructor(message, data, status) {
    super(message);
    this.name = "ApiError";
    this.data = data || {};
    this.status = status || 0;
    this.code = (data && data.error) || "error";
  }
}

function base64UrlToUint8Array(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

function webAuthnMessage(error) {
  if (!error) return "Passkey request failed. Please try again.";
  if (error.name === "NotAllowedError" || error.name === "AbortError") {
    return "The passkey prompt was cancelled or timed out. Try again when you are ready.";
  }
  if (error.name === "InvalidStateError") return "This device already has a passkey for that account.";
  if (error.name === "SecurityError") return "Passkeys cannot be used on this address. Open the site over HTTPS.";
  if (error.name === "NotSupportedError") return "This browser or device cannot create passkeys.";
  return error.message || "Passkey request failed. Please try again.";
}

async function api(path, options = {}) {
  const init = { method: options.method || "GET", credentials: "same-origin", headers: { accept: "application/json" } };
  if (options.body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiError("Network error. Check your connection and try again.", { error: "network_error" }, 0);
  }
  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    throw new ApiError((data && data.message) || `Request failed (${response.status}).`, data, response.status);
  }
  return data;
}

function fleaMarketFinderApp() {
  return {
    zip: "",
    miles: 25,
    loading: false,
    searched: false,
    error: "",
    results: [],
    center: null,
    rssUrl: "",
    copied: "",

    status: null,
    proPrice: "9.00",

    me: null,
    passkeySupported: false,
    authMode: "signup",
    authForm: { name: "" },
    authBusy: false,
    authError: "",
    alertEmail: "",
    editingAlertEmail: false,
    emailBusy: false,
    emailMessage: { type: "", text: "" },

    notifyForm: { enabled: true, mode: "individual", advance_hours: 24, digest_frequency: "daily", digest_limit: 1 },
    settingsBusy: false,
    settingsMessage: { type: "", text: "" },

    saveForm: { label: "", zip: "", miles: 25, email_alerts: false },
    searchBusy: false,
    searchMessage: { type: "", text: "" },

    pushSupported: false,
    pushBusy: false,
    pushMessage: { type: "", text: "" },
    pushSubscriptions: 0,
    swRegistration: null,

    proBusy: false,
    proMessage: { type: "", text: "" },

    mcpEndpoint: "",
    mcpTokenPlain: "",
    mcpBusy: false,
    mcpMessage: { type: "", text: "" },

    toasts: [],
    toastSeq: 0,

    async init() {
      this.passkeySupported = Boolean(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);
      this.pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

      const params = new URLSearchParams(window.location.search);
      const paramZip = (params.get("zip") || "").trim();
      const paramMiles = Number.parseInt(params.get("miles") || "", 10);
      if (/^\d{5}$/.test(paramZip)) {
        this.zip = paramZip;
        this.miles = Number.isFinite(paramMiles) && paramMiles >= 1 && paramMiles <= 500 ? paramMiles : 25;
        await this.search();
      }
      if (params.get("pro") === "success" && params.get("order")) {
        this.proMessage = { type: "info", text: "Thanks! Checking your Bitcoin payment with BTCPay…" };
        this.$nextTick(() => this.scrollToId("pro"));
        void this.pollOrder(params.get("order"), 0);
      }
      await Promise.all([this.loadStatus(), this.loadMe()]);
      if (this.me) {
        this.saveForm.zip = this.saveForm.zip || this.zip || "";
        this.saveForm.miles = this.miles || 25;
      }
      if (this.pushSupported) this.registerServiceWorker();
    },

    async loadStatus() {
      try {
        this.status = await api("/api/status");
        if (this.status && this.status.pro_price_usd) this.proPrice = this.status.pro_price_usd;
      } catch {
        /* status is non-critical */
      }
    },

    async registerServiceWorker() {
      try {
        this.swRegistration = await navigator.serviceWorker.register("/sw.js");
      } catch (error) {
        console.warn("Service worker registration failed", error);
      }
    },

    async loadMe() {
      try {
        this.me = await api("/api/me");
        this.pushSubscriptions = this.me.push_subscriptions || 0;
        this.proPrice = this.me.pro_price_usd || this.proPrice;
        this.mcpEndpoint = (this.me.mcp && this.me.mcp.endpoint) || `${window.location.origin}/mcp`;
        if (this.me) {
          this.saveForm.zip = this.saveForm.zip || this.zip || "";
          this.saveForm.miles = this.miles || 25;
          if (this.me.user.email) this.alertEmail = this.me.user.email;
          this.editingAlertEmail = !this.me.user.email;
          if (this.me.notifications) {
            this.notifyForm = {
              enabled: Boolean(this.me.notifications.enabled),
              mode: this.me.notifications.mode || "individual",
              advance_hours: this.me.notifications.advance_hours || 24,
              digest_frequency: this.me.notifications.digest_frequency || "daily",
              digest_limit: this.me.notifications.digest_limit || 1,
            };
          }
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          this.me = null;
          this.pushSubscriptions = 0;
        }
      }
    },

    notify(text, type = "info") {
      const id = ++this.toastSeq;
      this.toasts.push({ id, text, type });
      window.setTimeout(() => {
        this.toasts = this.toasts.filter((toast) => toast.id !== id);
      }, 4500);
    },

    formatDate(value) {
      if (!value) return "-";
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return "-";
      return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    },

    scrollToId(id) {
      const el = document.getElementById(id);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      const nav = document.getElementById("mainNav");
      if (nav && nav.classList.contains("show") && window.bootstrap) {
        window.bootstrap.Collapse.getOrCreateInstance(nav).hide();
      }
    },

    goToAccount() {
      if (!this.me) this.authMode = "signin";
      this.scrollToId("account");
    },

    cleanZip(value) {
      return String(value || "").replace(/\D/g, "").slice(0, 5);
    },

    async search(forceMiles) {
      if (typeof forceMiles === "number") this.miles = forceMiles;
      this.zip = this.cleanZip(this.zip);
      this.error = "";
      if (!/^\d{5}$/.test(this.zip)) {
        this.error = "Enter a 5-digit US ZIP code, for example 90210.";
        return;
      }
      this.loading = true;
      this.searched = true;
      try {
        const data = await api(`/api/markets?zip=${encodeURIComponent(this.zip)}&miles=${this.miles}&limit=60`);
        this.results = data.markets || [];
        this.center = data.center;
        this.rssUrl = data.rss_url;
        const url = new URL(window.location.href);
        url.searchParams.set("zip", this.zip);
        url.searchParams.set("miles", String(this.miles));
        url.searchParams.delete("pro");
        url.searchParams.delete("order");
        window.history.replaceState({}, "", url.pathname + url.search + url.hash);
        this.$nextTick(() => this.scrollToId(this.results.length ? this.results[0].id ? "market-" + this.results[0].id : "find" : "find"));
      } catch (error) {
        this.error = error.message || "Search failed. Please try again.";
        this.results = [];
        this.center = null;
        this.rssUrl = "";
        this.notify(this.error, "error");
      } finally {
        this.loading = false;
      }
    },

    quickSearch(zip, miles) {
      this.zip = zip;
      this.miles = miles;
      void this.search();
    },

    mapUrl(market) {
      const query = `${market.lat},${market.lon}`;
      return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
    },

    async copyText(value, key) {
      if (!value) return;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(value);
        } else {
          const area = document.createElement("textarea");
          area.value = value;
          area.style.position = "fixed";
          area.style.opacity = "0";
          document.body.appendChild(area);
          area.select();
          document.execCommand("copy");
          area.remove();
        }
        this.copied = key;
        this.notify("Copied to clipboard.");
        window.setTimeout(() => {
          if (this.copied === key) this.copied = "";
        }, 2000);
      } catch {
        this.notify("Could not copy automatically. Select and copy the URL manually.", "error");
      }
    },

    copyRss() {
      void this.copyText(this.rssUrl, "rss");
    },

    async register() {
      this.authError = "";
      if (!this.authForm.name.trim()) {
        this.authError = "Tell us what to call you.";
        return;
      }
      if (!this.passkeySupported) {
        this.authError = "This browser cannot create passkeys.";
        return;
      }
      this.authBusy = true;
      try {
        const optionsResponse = await api("/api/auth/register/options", { method: "POST", body: { name: this.authForm.name } });
        let attestation;
        try {
          attestation = await SimpleWebAuthnBrowser.startRegistration({ optionsJSON: optionsResponse.options });
        } catch (error) {
          throw new Error(webAuthnMessage(error));
        }
        await api("/api/auth/register/verify", { method: "POST", body: { response: attestation } });
        await this.loadMe();
        this.authForm = { name: "" };
        this.notify("Passkey account created. You are signed in!");
        this.saveForm.zip = this.saveForm.zip || this.zip || "";
        this.saveForm.miles = this.miles || 25;
      } catch (error) {
        this.authError = error.message || "Could not create the account.";
      } finally {
        this.authBusy = false;
      }
    },

    async login() {
      this.authError = "";
      if (!this.passkeySupported) {
        this.authError = "This browser cannot use passkeys.";
        return;
      }
      this.authBusy = true;
      try {
        const optionsResponse = await api("/api/auth/login/options", { method: "POST", body: {} });
        let assertion;
        try {
          assertion = await SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: optionsResponse.options });
        } catch (error) {
          throw new Error(webAuthnMessage(error));
        }
        await api("/api/auth/login/verify", { method: "POST", body: { response: assertion } });
        await this.loadMe();
        this.notify("Welcome back!");
      } catch (error) {
        this.authError = error.message || "Could not sign in.";
      } finally {
        this.authBusy = false;
      }
    },

    async logout() {
      try {
        await api("/api/auth/logout", { method: "POST" });
      } catch {
        /* ignore */
      }
      this.me = null;
      this.pushSubscriptions = 0;
      this.mcpTokenPlain = "";
      this.mcpMessage = { type: "", text: "" };
      this.authMode = "signin";
      this.notify("Signed out.");
    },

    async addSearch() {
      if (!this.me) return;
      this.searchMessage = { type: "", text: "" };
      const zip = this.cleanZip(this.saveForm.zip);
      this.saveForm.zip = zip;
      if (!/^\d{5}$/.test(zip)) {
        this.searchMessage = { type: "error", text: "Enter a 5-digit ZIP code for this saved search." };
        return;
      }
      this.searchBusy = true;
      try {
        const body = {
          label: this.saveForm.label,
          zip,
          miles: this.saveForm.miles,
          email_alerts: Boolean(this.saveForm.email_alerts && this.me.user.pro),
        };
        await api("/api/searches", { method: "POST", body });
        await this.loadMe();
        this.saveForm.label = "";
        this.saveForm.email_alerts = false;
        this.searchMessage = { type: "success", text: "Saved! Your private RSS feed is ready above." };
      } catch (error) {
        this.searchMessage = { type: "error", text: error.message || "Could not save that search." };
      } finally {
        this.searchBusy = false;
      }
    },

    async toggleEmail(search) {
      if (!this.me) return;
      if (!this.me.user.pro) {
        this.proMessage = { type: "error", text: "Email alerts are a Pro feature. Upgrade below to switch them on." };
        this.notify("Email alerts are a Pro feature.", "error");
        this.scrollToId("pro");
        return;
      }
      if (!search.email_alerts && !this.me.user.email) {
        this.emailMessage = { type: "error", text: "Add an email for Pro alerts first, then turn on alerts for this search." };
        this.editingAlertEmail = true;
        this.$nextTick(() => document.getElementById("alertEmail")?.focus());
        this.notify("Add an email for Pro alerts first.", "error");
        return;
      }
      try {
        await api(`/api/searches/${search.id}`, { method: "PATCH", body: { email_alerts: !search.email_alerts } });
        await this.loadMe();
        this.notify(search.email_alerts ? "Email alerts turned off." : "Email alerts turned on.");
      } catch (error) {
        this.notify(error.message || "Could not update the search.", "error");
      }
    },

    startEditEmail() {
      this.alertEmail = (this.me && this.me.user.email) || "";
      this.editingAlertEmail = true;
      this.emailMessage = { type: "", text: "" };
      this.$nextTick(() => document.getElementById("alertEmail")?.focus());
    },

    async saveAlertEmail() {
      this.emailMessage = { type: "", text: "" };
      if (!this.me || !this.me.user.pro) return;
      const email = this.alertEmail.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        this.emailMessage = { type: "error", text: "Enter a valid email address for Pro alerts." };
        return;
      }
      this.emailBusy = true;
      try {
        await api("/api/pro/email", { method: "POST", body: { email } });
        await this.loadMe();
        this.editingAlertEmail = false;
        this.emailMessage = { type: "success", text: "Alert email saved. You can now turn on email alerts for any saved search." };
        this.notify("Pro alert email saved.");
      } catch (error) {
        this.emailMessage = { type: "error", text: error.message || "Could not save that email." };
      } finally {
        this.emailBusy = false;
      }
    },

    async deleteSearch(search) {
      if (!window.confirm("Remove this saved search and its RSS feed?")) return;
      try {
        await api(`/api/searches/${search.id}`, { method: "DELETE" });
        await this.loadMe();
        this.notify("Saved search removed.");
      } catch (error) {
        this.notify(error.message || "Could not remove the search.", "error");
      }
    },

    async sendTestEmail(search) {
      try {
        await api(`/api/searches/${search.id}/test-email`, { method: "POST" });
        this.notify("Test email sent. Check your inbox (and spam folder).");
      } catch (error) {
        this.notify(error.message || "Could not send the test email.", "error");
      }
    },

    async enablePush() {
      this.pushMessage = { type: "", text: "" };
      if (!this.me) {
        this.notify("Create a passkey account first, then enable web push.");
        this.scrollToId("account");
        return;
      }
      if (!this.pushSupported) {
        this.pushMessage = { type: "error", text: "Web Push is not available in this browser." };
        return;
      }
      this.pushBusy = true;
      try {
        const keyData = await api("/api/push/key");
        if (!keyData.enabled || !keyData.publicKey) {
          throw new Error("Web push is not configured on the server yet.");
        }
        const permission = await Notification.requestPermission();
        if (permission !== "granted") {
          throw new Error("Notifications are blocked. Allow notifications for this site in your browser settings and try again.");
        }
        const registration = this.swRegistration || (await navigator.serviceWorker.register("/sw.js"));
        await navigator.serviceWorker.ready;
        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
          subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: base64UrlToUint8Array(keyData.publicKey),
          });
        }
        await api("/api/push/subscribe", { method: "POST", body: { subscription: subscription.toJSON() } });
        await this.loadMe();
        this.pushMessage = { type: "success", text: "Web push is on for this device. New matches will show up here." };
        this.notify("Web push enabled for this device.");
      } catch (error) {
        const message = error.message || "Could not enable web push.";
        this.pushMessage = { type: "error", text: message };
        this.notify(message, "error");
      } finally {
        this.pushBusy = false;
      }
    },

    async testPush() {
      this.pushMessage = { type: "", text: "" };
      this.pushBusy = true;
      try {
        const result = await api("/api/push/test", { method: "POST" });
        this.pushMessage = { type: "success", text: `Test push sent to ${result.sent} device${result.sent === 1 ? "" : "s"}.` };
        this.notify("Test push sent.");
      } catch (error) {
        const message = error.message || "Could not send a test push.";
        this.pushMessage = { type: "error", text: message };
        this.notify(message, "error");
      } finally {
        this.pushBusy = false;
      }
    },

    socialLabel(platform) {
      const labels = { facebook: "Facebook", instagram: "Instagram", twitter: "X / Twitter", youtube: "YouTube", tiktok: "TikTok", pinterest: "Pinterest", linkedin: "LinkedIn" };
      return labels[platform] || platform;
    },

    socialIcon(platform) {
      const icons = { facebook: "facebook", instagram: "instagram", twitter: "x-twitter", x: "x-twitter", youtube: "youtube", pinterest: "pinterest", linkedin: "linkedin" };
      return icons[platform] || "link";
    },

    async saveNotificationSettings() {
      this.settingsMessage = { type: "", text: "" };
      if (!this.me) return;
      const advance = Number(this.notifyForm.advance_hours);
      if (!Number.isInteger(advance) || advance < 1 || advance > 336) {
        this.settingsMessage = { type: "error", text: "Advance notice must be a whole number of hours between 1 and 336." };
        return;
      }
      const maxLimit = this.notifyForm.digest_frequency === "weekly" ? 28 : 24;
      const limit = Number(this.notifyForm.digest_limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
        this.settingsMessage = { type: "error", text: `Digest limit must be between 1 and ${maxLimit} per ${this.notifyForm.digest_frequency === "weekly" ? "week" : "day"}.` };
        return;
      }
      this.settingsBusy = true;
      try {
        const result = await api("/api/settings/notifications", {
          method: "PATCH",
          body: {
            enabled: Boolean(this.notifyForm.enabled),
            mode: this.notifyForm.mode,
            advance_hours: advance,
            digest_frequency: this.notifyForm.digest_frequency,
            digest_limit: limit,
          },
        });
        await this.loadMe();
        this.settingsMessage = { type: "success", text: "Notification settings saved." };
        this.notify("Notification settings saved.");
      } catch (error) {
        this.settingsMessage = { type: "error", text: error.message || "Could not save notification settings." };
        this.notify(this.settingsMessage.text, "error");
      } finally {
        this.settingsBusy = false;
      }
    },

    async createMcpToken() {
      this.mcpMessage = { type: "", text: "" };
      if (!this.me) return;
      if (!this.me.user.pro) {
        this.mcpMessage = { type: "error", text: "MCP access is a Pro feature. Upgrade to generate your personal token." };
        return;
      }
      if (this.me.mcp && this.me.mcp.token && !window.confirm("Rotate your MCP token? The old token will stop working immediately.")) return;
      this.mcpBusy = true;
      try {
        const result = await api("/api/pro/mcp-token", { method: "POST" });
        this.mcpTokenPlain = result.token;
        this.mcpMessage = { type: "success", text: "New MCP token generated. Copy it now - only a hash is stored on the server." };
        await this.loadMe();
        this.notify("MCP token ready. Copy it before leaving the page.");
      } catch (error) {
        this.mcpTokenPlain = "";
        this.mcpMessage = { type: "error", text: error.message || "Could not generate an MCP token." };
        this.notify(this.mcpMessage.text, "error");
      } finally {
        this.mcpBusy = false;
      }
    },

    async startCheckout() {
      this.proMessage = { type: "", text: "" };
      if (!this.me) {
        this.authMode = "signup";
        this.notify("Create a free passkey account first, then come back to upgrade.");
        this.scrollToId("account");
        return;
      }
      if (this.me.user.pro) {
        this.notify("Pro is already active on this account.");
        return;
      }
      this.proBusy = true;
      try {
        const result = await api("/api/pro/checkout", { method: "POST", body: { plan: "pro_yearly" } });
        if (!result.checkout_link) throw new Error("BTCPay did not return a checkout link.");
        window.location.href = result.checkout_link;
      } catch (error) {
        const message = error.message || "Could not start Bitcoin checkout.";
        this.proMessage = { type: "error", text: message };
        this.notify(message, "error");
        this.proBusy = false;
      }
    },

    async pollOrder(orderId, attempt = 0) {
      try {
        const data = await api(`/api/pro/status?order=${encodeURIComponent(orderId)}`);
        this.me = await api("/api/me").catch(() => this.me);
        const status = data.order.status;
        if (data.order.credited) {
          this.proMessage = { type: "success", text: "Payment seen - Pro is active now! No confirmation wait. If the payment later fails or is invalidated, Pro will be cancelled automatically." };
          this.notify("Pro activated. Happy hunting!");
          const url = new URL(window.location.href);
          url.searchParams.delete("pro");
          url.searchParams.delete("order");
          window.history.replaceState({}, "", url.pathname + url.search + url.hash);
          return;
        }
        if (data.order.revoked_at) {
          this.proMessage = { type: "error", text: "That payment was invalidated, so the Pro access from it was cancelled. You can start a new checkout below." };
          return;
        }
        if (status === "Expired" || status === "Invalid") {
          this.proMessage = { type: "error", text: "That BTCPay invoice expired or became invalid. You can start a new checkout below." };
          return;
        }
        this.proMessage = { type: "info", text: "Waiting for your Bitcoin payment. Pro activates the moment BTCPay sees it - this page checks every few seconds." };
        if (attempt < 40) window.setTimeout(() => void this.pollOrder(orderId, attempt + 1), 5000);
      } catch (error) {
        this.proMessage = { type: "error", text: error.message || "Could not check the order status yet. Refresh in a minute." };
      }
    },
  };
}

document.addEventListener("alpine:init", () => {
  window.Alpine.data("app", fleaMarketFinderApp);
});
