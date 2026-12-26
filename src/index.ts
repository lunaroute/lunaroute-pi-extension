import { VERSION, type ExtensionAPI, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import {
  LUNAROUTE_DEFAULT_PROVIDER_RETRIES,
  LUNAROUTE_PROVIDER,
  SYSTEMONE_CLASSIFIER_API,
  buildRetryingStreamSimple,
  buildAttributionHeaders,
  createSystemOneClassifier,
  firstRunHint,
  generateSessionId,
  isClassifierConfig,
  readPersistedModels,
  resolveApi,
  resolveMcpUrl,
  resolveRoutingUrl,
  supportsClassifierModels,
  toStoredModel,
  PREFERRED_DEFAULT_MODEL_ID,
  type LunarouteClassifierImpl,
  type LunarouteModelConfig,
  type LunarouteProviderConfig,
  type WireApi,
} from "./lunaroute.js";
import { findProjectRoot, projectHeaders, readSessionProject, setSessionRoot } from "./project.js";
import { lunarouteOAuth } from "./login.js";
import { createRefreshModels } from "./discovery.js";
import { createLunarouteMcpClient, registerWebTools } from "./web-tools.js";
import { registerImageTools } from "./image-tools.js";
import { registerImageBudget } from "./image-budget.js";
import { registerConvertTools } from "./convert-tools.js";
import { mcpEnabled, readSettings, usageInsightsEnabled } from "./settings.js";
import {
  _resetInsightsState,
  emptyStats,
  fetchUsage,
  isInsightsOn,
  nudgeMessage,
  parseQueueMs,
  recordQueueWait,
  setInsightsOn,
  type SessionQueueStats,
} from "./usage.js";
import { registerLunarouteSettingsCommand } from "./settings-ui.js";
import { createRequire } from "node:module";

// One-time-per-process migration notice (kata 4ws9): the extension no longer
// uses pi-mcp-adapter — first-class tools cover the hosted server directly.
// Users who installed the adapter at our old hint can remove it; stay soft
// because the adapter may still serve their OTHER MCP servers.
export const ADAPTER_MIGRATION_NOTICE =
  "LunaRoute no longer uses pi-mcp-adapter. Remove it with `pi remove npm:pi-mcp-adapter` unless other MCP servers need it.";

let adapterNoticeShown = false;
let adapterInstalledOverride: (() => boolean) | undefined;

export function isPiMcpAdapterInstalled(): boolean {
  if (adapterInstalledOverride) return adapterInstalledOverride();
  let resolve: (spec: string) => string;
  try {
    resolve = createRequire(import.meta.url).resolve;
  } catch {
    return false;
  }
  try {
    resolve("pi-mcp-adapter");
    return true;
  } catch (e) {
    // ERR_PACKAGE_PATH_NOT_EXPORTED still means "package found".
    return (e as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND";
  }
}

function maybeShowAdapterMigrationNotice(ui: {
  notify(message: string, type?: "info" | "warning" | "error"): void;
}): void {
  if (adapterNoticeShown) return;
  if (!isPiMcpAdapterInstalled()) return;
  adapterNoticeShown = true;
  ui.notify(ADAPTER_MIGRATION_NOTICE, "info");
}

export function _resetAdapterNoticeState(): void {
  adapterNoticeShown = false;
  adapterInstalledOverride = undefined;
}

/** Test-only: force the adapter-presence answer. */
export function _setAdapterInstalledOverride(fn: (() => boolean) | undefined): void {
  adapterInstalledOverride = fn;
}

// Process-wide usage-insight state. The check guard is per process by design
// (see the spec): a reload/resume that re-fires session_start must not re-notify.
let usageCheckDone = false;
let usageStats = emptyStats();

/** Test-only: reset the usage state between extension loads. */
export function _resetUsageState(): void {
  usageCheckDone = false;
  usageStats = emptyStats();
  _resetInsightsState();
}

/** Test-only: the session's accumulated queue stats. */
export function _getUsageStats(): SessionQueueStats {
  return usageStats;
}

/** The built-in transport for a wire format, resolved from the host's
 * `pi-ai/compat` entry — the only pi-ai subpath the extension loader aliases to
 * its own copy (a `./api/*` specifier would load the extension's peer copy). */
export function loadBuiltinApi(api: WireApi): ProviderStreams {
  return api === "openai-completions" ? openAICompletionsApi() : openAIResponsesApi();
}

export default function lunarouteExtension(pi: ExtensionAPI, version: string = VERSION): void {
  const sessionId = generateSessionId();
  const mcpDeps = { env: process.env, version, sessionId };
  // Classifier models (pi >= 0.99.0) are gated off on older hosts so the
  // registration keeps v0.13.0 behavior there (systemone stays filtered).
  const classifiersEnabled = supportsClassifierModels(version);
  // pi's built-in System One transport, loaded on the first classify call. The
  // specifier is a widened string so tsc/vitest never resolve a module absent
  // from the 0.84.x floor; the gate makes it unreachable there.
  const loadSystemOne = async (): Promise<{ typesafeSystemOneApi: () => LunarouteClassifierImpl }> => {
    const specifier: string = "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
    return (await import(/* @vite-ignore */ specifier)) as {
      typesafeSystemOneApi: () => LunarouteClassifierImpl;
    };
  };
  // Tracks the session's current model so the post-login refresh can tell
  // whether the user already has a model (don't override) or has none yet.
  let currentModel: Model<Api> | undefined;
  // One warning per session for a rejected key; a retry storm must not spam.
  let keyRejectedNotified = false;
  // Latest session UI (kata 9v71): lets the auto-pick report what it selected
  // or why it failed. Headless hosts never set it — notifications just skip.
  let latestUi: { notify(message: string, type?: "info" | "warning" | "error"): void } | undefined;
  // Best-effort user notification from the refresh callback: info messages
  // are dropped without a UI; warnings fall back to console.warn. A host UI
  // quirk (omp hardening, kata npw2) must never break the refresh it rides on.
  const notifyUser = (message: string, type: "info" | "warning"): void => {
    try {
      if (latestUi) latestUi.notify(message, type);
      else if (type === "warning") console.warn(message);
    } catch {
      if (type === "warning") {
        try {
          console.warn(message);
        } catch {
          /* terminal unavailable — nothing left to do */
        }
      }
    }
  };

  registerLunarouteSettingsCommand(pi, mcpDeps, () => usageStats);
  // Unconditional like the other hooks: a context request for a Lunaroute model
  // must never exceed the gateway's images-per-request cap.
  registerImageBudget(pi);

  // Once-per-process usage check (spec §D): the server-owned snapshot drives
  // the nudge. Best-effort and bounded — session_start must never hang on a
  // stalled MCP call, and anything unexpected is silent.
  const runUsageInsightCheck = async (key: string): Promise<void> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const client = createLunarouteMcpClient({
        url: resolveMcpUrl(process.env),
        headers: () => ({
          "LUNAROUTE-API-KEY": key,
          ...buildAttributionHeaders(version, sessionId),
          ...projectHeaders(readSessionProject()),
        }),
        fetchImpl: fetch,
      });
      const snapshot = await fetchUsage(client, controller.signal);
      const message = snapshot ? nudgeMessage(snapshot) : undefined;
      if (message) notifyUser(message, "info");
    } catch {
      // Silent: insights are advisory.
    } finally {
      clearTimeout(timeout);
    }
  };

  const providerConfig: LunarouteProviderConfig = {
    name: "LunaRoute",
    baseUrl: resolveRoutingUrl(process.env),
    api: resolveApi(process.env),
    authHeader: true,
    headers: buildAttributionHeaders(version, sessionId),
    // Provider-level retries are the only retry that reads the gateway's
    // Retry-After; pi leaves them off by default. Scoped to this provider so a
    // user's global retry.provider.maxRetries still wins (including 0).
    streamSimple: buildRetryingStreamSimple(
      LUNAROUTE_DEFAULT_PROVIDER_RETRIES,
      loadBuiltinApi,
      () => readSettings(process.env).providerRetries,
      () => readSessionProject(),
    ),
    // Re-register on login so a rotated key takes effect without restarting
    // Pi: dispose first (the adapter throws on a duplicate server name), then
    // register with the freshly obtained key — no getApiKeyForProvider race.
    // MCP is optional: a registration failure never fails the login.
    oauth: {
      ...lunarouteOAuth,
      async login(callbacks) {
        const creds = await lunarouteOAuth.login(callbacks);
        // First-class tools on a fresh login (kata akyg/e30g/zpzt): the
        // session_start path may have skipped registration (no key then).
        // Master-gated by the mcp toggle (kata 4ws9); family toggles apply
        // inside each register* call. Fire-and-forget — register* never throw.
        const settings = readSettings(process.env);
        if (mcpEnabled(settings)) {
          void registerWebTools(pi, { key: creds.access, ...mcpDeps, settings }).catch(() => {});
          // Settings re-read at each call site: several awaits separate these
          // from the read above, and a /lunaroute toggle in between must win
          // (roborev job 1670).
          void registerImageTools(pi, { key: creds.access, ...mcpDeps, settings: readSettings(process.env) }).catch(() => {});
          void registerConvertTools(pi, { key: creds.access, ...mcpDeps, settings: readSettings(process.env) }).catch(() => {});
        }
        return creds;
      },
    },
    refreshModels: createRefreshModels(process.env, {
      classifiers: classifiersEnabled,
      // After a refresh, if the user has no model selected (first /login
      // lunaroute, before any default is saved), auto-pick the first
      // LunaRoute model so they don't have to run /model manually — from the
      // fresh catalog, or the persisted one when the network attempt failed
      // (kata 9v71). setModel also saves it as the default, which persist+
      // restore then remembers on every later launch. The one-time "no
      // default model is configured for provider 'lunaroute'" notice Pi
      // shows before this refresh runs is a core limitation (its
      // defaultModelPerProvider map is static and not extensible for dynamic
      // providers) — so we say clearly what we picked right after it.
      onCatalogRefreshed: (models) => {
        // Classifier models are not chat models: never auto-pick one.
        const chatModels = models.filter((m): m is LunarouteModelConfig => !isClassifierConfig(m));
        if (!chatModels.length) return;
        const noModel = !currentModel || (currentModel.provider === "unknown" && currentModel.id === "unknown");
        if (!noModel) return;
        // Prefer the flash tier so a fresh login doesn't start on the full
        // GLM 5.3 (kata nnvh); first catalog model otherwise.
        const picked = chatModels.find((m) => m.id === PREFERRED_DEFAULT_MODEL_ID) ?? chatModels[0];
        void pi
          .setModel(
            toStoredModel(picked, resolveRoutingUrl(process.env), resolveApi(process.env)),
          )
          .then((applied) => {
            // false = auth not configured yet (e.g. unauthenticated
            // refresh) — benign, nothing to report.
            if (!applied) return;
            notifyUser(`LunaRoute: set ${picked.name ?? picked.id} as default model (change with /model)`, "info");
          })
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            notifyUser(`LunaRoute: could not auto-select a default model: ${message}`, "warning");
          });
      },
    }),
    models: readPersistedModels(process.env, classifiersEnabled),
    ...(classifiersEnabled
      ? { classifiers: { [SYSTEMONE_CLASSIFIER_API]: createSystemOneClassifier(loadSystemOne) } }
      : {}),
  };
  pi.registerProvider(LUNAROUTE_PROVIDER, providerConfig as unknown as ProviderConfig);

  pi.on("session_start", async (_event, ctx) => {
    currentModel = ctx.model;
    // Repo project (kata ga6g): resolved from the session directory, refreshed
    // on resume/fork. Before this line no request carries a project.
    // Hosts (and test fakes) that omit cwd must not crash session_start.
    setSessionRoot(typeof ctx.cwd === "string" && ctx.cwd ? findProjectRoot(ctx.cwd) : undefined);
    keyRejectedNotified = false;
    // Session stats are per session, so reset them before any early return
    // (a logged-out session must not keep the previous session's numbers).
    usageStats = emptyStats();
    setInsightsOn(usageInsightsEnabled(process.env, readSettings(process.env)));
    if (ctx.hasUI) latestUi = ctx.ui;
    const settings = readSettings(process.env);
    const key = await ctx.modelRegistry.getApiKeyForProvider(LUNAROUTE_PROVIDER);
    // Hint derives from the key lookup (works on hosts without
    // getProviderAuthStatus, e.g. oh-my-pi): a resolvable key — stored OAuth
    // or ambient apiKey — means the user is configured.
    if (ctx.hasUI && !key) {
      ctx.ui.notify(firstRunHint(), "info");
    }
    if (!key) return; // not logged in — silent, no tool registration

    // Usage insights: the once-per-process guard is set only when the check
    // actually runs, so an off toggle never consumes it. Session stats were
    // already reset at the top of session_start.
    if (ctx.hasUI && isInsightsOn() && !usageCheckDone) {
      usageCheckDone = true;
      void runUsageInsightCheck(key);
    }

    maybeShowAdapterMigrationNotice(ctx.ui);
    if (mcpEnabled(settings)) {
      // Master gate (kata 4ws9): the mcp toggle governs every MCP-backed
      // family; each family's own toggle applies inside register*.
      await registerWebTools(pi, { key, ...mcpDeps, settings });
      // Settings are read AT each call site: the key lookup above awaited,
      // and a /lunaroute toggle landing in that window must not be bypassed
      // by a stale "on" snapshot (roborev job 1670).
      await registerImageTools(pi, { key, ...mcpDeps, settings: readSettings(process.env) });
      await registerConvertTools(pi, { key, ...mcpDeps, settings: readSettings(process.env) });
    }
  });

  // Per-response queue time (spec §D). Registered unconditionally so a
  // settings toggle takes effect live; the header check runs first, so other
  // providers cost one lookup and no file I/O.
  pi.on("after_provider_response", (event) => {
    const ms = parseQueueMs(event.headers);
    if (ms === undefined || !isInsightsOn()) return;
    usageStats = recordQueueWait(usageStats, ms);
  });

  pi.on("model_select", (event) => {
    currentModel = event.model;
  });

  // Pi never emits after_provider_response for error statuses (verified against
  // 0.85.1), so a rejected key is detected on the settled assistant message:
  // it carries its own provider, stopReason "error", and the gateway's message.
  pi.on("agent_end", (event, ctx) => {
    const messages = event.messages ?? [];
    const last = messages[messages.length - 1] as
      | { role?: string; provider?: string; stopReason?: string; errorMessage?: string }
      | undefined;
    if (!last || last.role !== "assistant" || last.provider !== LUNAROUTE_PROVIDER) return;
    const detail = last.errorMessage ?? "";
    if (last.stopReason !== "error" || !(detail.startsWith("401") || detail.includes("HTTP 401"))) return;
    if (keyRejectedNotified) return;
    keyRejectedNotified = true;
    const message =
      "LunaRoute rejected the stored key (HTTP 401) — it was rotated or revoked. Run /login lunaroute to sign in again.";
    // Direct ctx, not notifyUser: that helper is scoped to the refresh callback
    // and depends on latestUi having been captured at session_start.
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else console.warn(message);
  });
}
