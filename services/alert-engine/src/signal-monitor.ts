import { AlertSeverity, type AlertRecord } from "@airchive/types";
import { randomUUID } from "node:crypto";

/**
 * Must stay strictly above ingestion's `DedupFilter` `MAX_SILENCE_MS` (60s)
 * plus poll/check jitter, otherwise stationary aircraft in full ADS-B coverage
 * trigger a false-positive warning every 60 seconds.
 */
const WARNING_AFTER_MS = 90_000;
const CRITICAL_AFTER_MS = 180_000;
const CHECK_INTERVAL_MS = 10_000;

type SignalTier = "ok" | "warning" | "critical";

export interface SignalLossMonitorOptions {
  warningAfterMs?: number;
  criticalAfterMs?: number;
}

export class SignalLossMonitor {
  private readonly tracked: ReadonlySet<string>;
  private readonly warningAfterMs: number;
  private readonly criticalAfterMs: number;
  private readonly lastSeen = new Map<string, number>();
  private readonly lastParked = new Map<string, boolean>();
  private readonly lastEmittedTier = new Map<string, SignalTier>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(trackedIcaos: string[], options: SignalLossMonitorOptions = {}) {
    this.tracked = new Set(
      trackedIcaos.map((i) => i.trim().toUpperCase()).filter(Boolean),
    );
    const warning = options.warningAfterMs ?? WARNING_AFTER_MS;
    const critical = options.criticalAfterMs ?? CRITICAL_AFTER_MS;
    this.warningAfterMs = warning > 0 ? warning : WARNING_AFTER_MS;
    this.criticalAfterMs =
      critical > this.warningAfterMs ? critical : this.warningAfterMs * 2;
  }

  recordSeen(icao: string, parked = false): void {
    const key = icao.trim().toUpperCase();
    this.lastSeen.set(key, Date.now());
    this.lastParked.set(key, parked);
    this.lastEmittedTier.set(key, "ok");
  }

  checkAll(): AlertRecord[] {
    const now = Date.now();
    const out: AlertRecord[] = [];

    for (const icao of this.tracked) {
      const seen = this.lastSeen.get(icao);
      if (seen === undefined) continue;

      // Parked aircraft routinely shut down transponders at the gate; silence
      // while parked is normal ground operation, not an in-flight signal loss.
      if (this.lastParked.get(icao) === true) {
        this.lastEmittedTier.set(icao, "ok");
        continue;
      }

      const age = now - seen;
      let tier: SignalTier = "ok";
      if (age > this.criticalAfterMs) tier = "critical";
      else if (age > this.warningAfterMs) tier = "warning";

      const prev = this.lastEmittedTier.get(icao) ?? "ok";
      if (tier === prev) continue;

      if (tier === "ok") {
        this.lastEmittedTier.set(icao, "ok");
        continue;
      }

      this.lastEmittedTier.set(icao, tier);

      const severity =
        tier === "critical" ? AlertSeverity.CRITICAL : AlertSeverity.WARNING;
      const id = randomUUID();
      const created_at = new Date();

      out.push({
        id,
        aircraft_icao: icao,
        severity,
        type: "SIGNAL_LOSS",
        message:
          tier === "critical"
            ? `Telemetry signal lost for more than ${Math.round(this.criticalAfterMs / 1000)} seconds`
            : `Telemetry signal stale for more than ${Math.round(this.warningAfterMs / 1000)} seconds`,
        data: {
          seconds_since_last_message: Math.round(age / 1000),
          tier,
        },
        acknowledged: false,
        created_at,
      });
    }

    return out;
  }

  start(onTick: (alerts: AlertRecord[]) => void): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      onTick(this.checkAll());
    }, CHECK_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export { CHECK_INTERVAL_MS, WARNING_AFTER_MS, CRITICAL_AFTER_MS };
