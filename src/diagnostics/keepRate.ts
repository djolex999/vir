export interface KeepRateResult {
  status: "ok" | "warn";
  label: string;
  detail: string;
}

export const KEEP_RATE_DAYS = 30;
const MIN_SESSIONS = 20;
const WARN_SHARE = 0.5;

// How often the classifier turns a session down. A model change once moved
// this from 3% to 57% over two months and nothing showed it.
export function keepRateCheck(s: { kept: number; notKept: number }): KeepRateResult | null {
  const total = s.kept + s.notKept;
  if (total < MIN_SESSIONS) return null;
  const share = s.notKept / total;
  const high = share >= WARN_SHARE;
  return {
    status: high ? "warn" : "ok",
    label: "sessions not kept",
    detail:
      `${s.notKept} of ${total} (${Math.round(share * 100)}%) in the last ${KEEP_RATE_DAYS} days held nothing worth a note` +
      (high ? " — unusually many; the reasons are in ~/.vir/daemon.log" : ""),
  };
}
