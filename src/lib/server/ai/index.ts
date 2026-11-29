import { realpath } from "node:fs/promises";
import { ProgressiveCache, taskQueue } from "./progressive";
import type { AIReport, AIUsage, AIAccount, AITotals, AIDiscoveredLogin, AIWindow } from "../../ai-types";
import { loadAccounts } from "./accounts";
import { discoverLogins } from "./discover";
import { fetchAccount } from "./providers";
import { sessionTotals, sessionsRoot } from "./sessions";

const QUOTA_TTL = 120000;
/** Clicking Refresh twice must not become two provider probes. */
const FORCED_QUOTA_FLOOR = 10000;

/**
 * How long a provider read stays usable. Cached percentages are wrong the moment a window turns
 * over, so an entry expires with the soonest window instead of running the full TTL. Windows that
 * already turned over are ignored: the provider owns that number, and re-asking in a loop is rude.
 */
export function quotaTtl(windows: AIWindow[], now = Date.now()) {
  const upcoming = windows
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
    .filter((at) => Number.isFinite(at) && at > now);
  if (!upcoming.length) return QUOTA_TTL;
  // A second past the turnover, so the provider has had a moment to publish the new window.
  return Math.max(1000, Math.min(QUOTA_TTL, Math.min(...upcoming) + 1000 - now));
}

const quotas = new Map<
  string,
  { expires: number; fetchedAt: number; promise: Promise<AIUsage>; lastGood?: AIUsage }
>();
const histories = new Map<string, { expires: number; promise: Promise<AITotals | undefined> }>();
function quota(a: AIAccount, force = false) {
  const key = JSON.stringify(a),
    old = quotas.get(key),
    now = Date.now();
  // A forced read ignores the TTL, but only once per floor, so repeated clicks cannot hammer a provider.
  if (old && old.expires > now && !(force && now - old.fetchedAt >= FORCED_QUOTA_FLOOR))
    return old.promise;
  const entry = {
    expires: now + QUOTA_TTL,
    fetchedAt: now,
    lastGood: old?.lastGood,
    promise: Promise.resolve(null as unknown as AIUsage),
  };
  entry.promise = fetchAccount(a).then((next) => {
    // Keep the last good numbers when a check fails, but mark them stale rather than inventing any.
    const served =
      next.status === "ok" || !entry.lastGood
        ? next
        : {
            ...entry.lastGood,
            checkedAt: next.checkedAt,
            status: next.status,
            stale: true,
            detail: next.detail,
          };
    if (next.status === "ok") entry.lastGood = next;
    entry.expires = Date.now() + quotaTtl(served.windows);
    return served;
  });
  if (quotas.size > 100) quotas.clear();
  quotas.set(key, entry);
  return entry.promise;
}
const reports = new ProgressiveCache<AIUsage>();
const discoveries = new ProgressiveCache<AIDiscoveredLogin[]>(30000, 20);
const runAccount = taskQueue(4);

export async function aiReport(days: number, limitsOnly = false, force = false): Promise<AIReport> {
  // A forced check has to re-read the providers, not replay the report cached from the last one.
  if (force) reports.expireAll();
  const accounts = await loadAccounts();
  const { resolved, roots } = await groupSessionRoots(accounts);
  const discovered = limitsOnly ? { value: [], pending: false } : discoveries.read(
    JSON.stringify(accounts), () => discoverLogins(accounts), [],
  );
  let pending = discovered.pending;
  const result = accounts.map(a => {
    const root = resolved.get(a.id);
    const shared = root ? roots.get(root)! : [];
    const duplicate = shared.length > 1 && shared[0].id !== a.id;
    const key = `${JSON.stringify(a)}:${days}:${limitsOnly}:${shared.map(a => a.id).join(",")}`;
    const entry = reports.read(key, () => runAccount(async () => {
      try {
        const historyKey = `${JSON.stringify(a)}:${days}:${Boolean(duplicate)}`;
        let history = histories.get(historyKey);
        if (!limitsOnly && (force || !history || history.expires <= Date.now())) {
          if (histories.size > 200) histories.clear();
          history = {
            expires: Date.now() + 120000,
            promise: a.source === "local" && !duplicate
              ? sessionTotals(a, days).catch(() => undefined)
              : Promise.resolve(undefined),
          };
          histories.set(historyKey, history);
        }
        const [usage, totals] = await Promise.all([quota(a, force), limitsOnly ? undefined : history?.promise]);
        return {
          ...usage,
          totals: totals ? { ...totals, ...(shared.length > 1 ? { sharedAccounts: shared.map(a => a.label) } : {}) } : usage.totals,
          lines: [...usage.lines, ...(shared.length > 1 ? [{ label: "Shared history", value: duplicate ? `Counted once under ${shared[0].label}; these sessions cannot be split by subscription.` : "These token and cost totals combine accounts sharing this folder." }] : [])],
        };
      } catch {
        return { account: a, status: "error" as const, checkedAt: new Date().toISOString(), windows: [], lines: [], detail: "Could not read usage. Try checking again." };
      }
    }), { account: a, status: "loading", checkedAt: new Date().toISOString(), windows: [], lines: [] });
    pending ||= entry.pending;
    return entry.value;
  });
  return { accounts: result, discovered: discovered.value, pending };
}

export async function groupSessionRoots(accounts: AIAccount[]) {
  const resolved = new Map(await Promise.all(accounts.map(async a => {
    const root = a.source === "local" ? sessionsRoot(a) : undefined;
    return [a.id, root ? await realpath(root).catch(() => root) : undefined] as const;
  })));
  const roots = new Map<string, AIAccount[]>();
  for (const a of accounts) {
    const root = resolved.get(a.id);
    if (root) roots.set(root, [...(roots.get(root) ?? []), a]);
  }
  return { resolved, roots };
}
