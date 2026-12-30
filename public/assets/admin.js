/* Flea Market Finder admin console — Alpine.js component. */
function adminApp() {
  return {
    data: null,
    error: "",
    forbidden: false,
    busy: false,
    syncBusy: false,
    syncMessage: { type: "", text: "" },
    eventMessage: { type: "", text: "" },
    eventForm: { title: "", body: "", url: "/", target_zip: "", target_miles: 50 },
    toasts: [],
    toastSeq: 0,

    get statCards() {
      if (!this.data) return [];
      const c = this.data.counts;
      return [
        { label: "Markets indexed", value: c.markets },
        { label: "States + DC", value: c.states },
        { label: "Accounts", value: c.users },
        { label: "Pro members", value: c.pro_users },
        { label: "Saved searches", value: c.saved_searches },
        { label: "Push devices", value: c.push_subscriptions },
        { label: "Passkeys", value: c.passkeys },
        { label: "Events", value: c.events },
        { label: "Payments settled", value: c.payments_settled },
        { label: "Payments pending", value: c.payments_pending },
        { label: "Email configured", value: this.data.components.email ? "Yes" : "No" },
        { label: "MCP enabled", value: this.data.components.mcp ? "Yes" : "No" },
      ];
    },

    notify(text, type = "info") {
      const id = ++this.toastSeq;
      this.toasts.push({ id, text, type });
      window.setTimeout(() => {
        this.toasts = this.toasts.filter((toast) => toast.id !== id);
      }, 4500);
    },

    async api(path, options = {}) {
      const init = { method: options.method || "GET", credentials: "same-origin", headers: { accept: "application/json" } };
      if (options.body !== undefined) {
        init.headers["content-type"] = "application/json";
        init.body = JSON.stringify(options.body);
      }
      const response = await fetch(path, init);
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (response.status === 401) {
        window.location.href = "/?admin=1";
        throw new Error("Session expired. Sign in again.");
      }
      if (response.status === 403) {
        this.forbidden = true;
        throw new Error((body && body.message) || "Admin access required.");
      }
      if (!response.ok) throw new Error((body && body.message) || `Request failed (${response.status}).`);
      return body;
    },

    async init() {
      await this.reload();
    },

    async reload() {
      this.busy = true;
      this.error = "";
      try {
        this.data = await this.api("/api/admin/overview");
        this.forbidden = false;
      } catch (error) {
        if (!this.forbidden) this.error = error.message || "Could not load admin data.";
      } finally {
        this.busy = false;
      }
    },

    async syncNow() {
      this.syncBusy = true;
      this.syncMessage = { type: "", text: "" };
      try {
        const response = await this.api("/api/admin/sync", { method: "POST" });
        this.data = response.overview;
        const r = response.result;
        this.syncMessage = {
          type: r.ok ? "success" : "error",
          text: r.ok
            ? `Sync finished in ${(r.duration_ms / 1000).toFixed(1)}s: ${r.fetched} fetched, ${r.inserted} new, ${r.updated} updated.`
            : `Sync failed: ${r.error || "unknown error"}`,
        };
        this.notify(r.ok ? "Market sync finished." : "Market sync failed.", r.ok ? "info" : "error");
      } catch (error) {
        this.syncMessage = { type: "error", text: error.message || "Sync request failed." };
      } finally {
        this.syncBusy = false;
      }
    },

    async sendEvent() {
      this.eventMessage = { type: "", text: "" };
      if (!this.eventForm.title.trim() || !this.eventForm.body.trim()) {
        this.eventMessage = { type: "error", text: "Title and message are required." };
        return;
      }
      this.busy = true;
      try {
        const body = {
          title: this.eventForm.title,
          body: this.eventForm.body,
          url: this.eventForm.url || "/",
        };
        if (this.eventForm.target_zip.trim()) {
          body.target_zip = this.eventForm.target_zip.trim();
          body.target_miles = this.eventForm.target_miles;
        }
        const response = await this.api("/api/admin/events", { method: "POST", body });
        const r = response.result;
        this.eventMessage = {
          type: "success",
          text: `Event queued (${r.id}). Push: ${r.push_sent} sent, ${r.push_failed} failed. Email: ${r.email_sent} sent, ${r.email_failed} failed.`,
        };
        this.eventForm.title = "";
        this.eventForm.body = "";
        this.eventForm.url = "/";
        this.notify("Notification event sent.");
        await this.reload();
      } catch (error) {
        this.eventMessage = { type: "error", text: error.message || "Could not send the event." };
      } finally {
        this.busy = false;
      }
    },

    async grantPro(user, days) {
      try {
        await this.api(`/api/admin/users/${encodeURIComponent(user.id)}/pro`, { method: "POST", body: { action: "grant", days } });
        this.notify(`Granted ${days} days of Pro to ${user.email}.`);
        await this.reload();
      } catch (error) {
        this.notify(error.message || "Could not update Pro.", "error");
      }
    },

    async revokePro(user) {
      if (!window.confirm(`Revoke Pro from ${user.email}?`)) return;
      try {
        await this.api(`/api/admin/users/${encodeURIComponent(user.id)}/pro`, { method: "POST", body: { action: "revoke" } });
        this.notify(`Pro revoked from ${user.email}.`);
        await this.reload();
      } catch (error) {
        this.notify(error.message || "Could not update Pro.", "error");
      }
    },

    async logout() {
      try {
        await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
      } catch {
        /* ignore */
      }
      window.location.href = "/";
    },
  };
}

document.addEventListener("alpine:init", () => {
  window.Alpine.data("adminApp", adminApp);
});
