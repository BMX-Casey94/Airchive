function envInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseTrackedAircraft(raw: string | undefined): string[] {
  if (raw === undefined || raw === "") return [];
  return raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
}

export interface AlertEngineConfig {
  redis: { host: string; port: number; password: string | undefined };
  trackedAircraft: string[];
  notifications: {
    sendgridApiKey: string | undefined;
    twilioAccountSid: string | undefined;
    twilioAuthToken: string | undefined;
    twilioFromNumber: string | undefined;
    alertEmailTo: string | undefined;
    alertSmsTo: string | undefined;
    alertEmailFrom: string;
    alertWebhookUrl: string | undefined;
  };
  retention: {
    /** Days to keep INFO and WARNING alerts (0 disables pruning). */
    infoWarningDays: number;
    /** Days to keep CRITICAL and EMERGENCY alerts (0 disables pruning). */
    criticalDays: number;
  };
  signalLoss: {
    warningAfterMs: number;
    criticalAfterMs: number;
  };
}

export function loadConfig(): AlertEngineConfig {
  const warningSec = Math.max(10, envInt("SIGNAL_LOSS_WARNING_SEC", 90));
  const criticalSec = Math.max(
    warningSec + 30,
    envInt("SIGNAL_LOSS_CRITICAL_SEC", 180),
  );
  return {
    redis: {
      host: process.env.REDIS_HOST ?? "127.0.0.1",
      port: envInt("REDIS_PORT", 6379),
      password: process.env.REDIS_PASSWORD || undefined,
    },
    trackedAircraft: parseTrackedAircraft(process.env.TRACKED_AIRCRAFT),
    notifications: {
      sendgridApiKey: process.env.SENDGRID_API_KEY || undefined,
      twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || undefined,
      twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || undefined,
      twilioFromNumber: process.env.TWILIO_FROM_NUMBER || undefined,
      alertEmailTo: process.env.ALERT_EMAIL_TO || undefined,
      alertSmsTo: process.env.ALERT_SMS_TO || undefined,
      alertEmailFrom:
        process.env.ALERT_EMAIL_FROM ?? "alerts@airchive.local",
      alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || undefined,
    },
    retention: {
      infoWarningDays: Math.max(0, envInt("ALERT_RETENTION_DAYS", 30)),
      criticalDays: Math.max(0, envInt("ALERT_CRITICAL_RETENTION_DAYS", 90)),
    },
    signalLoss: {
      warningAfterMs: warningSec * 1_000,
      criticalAfterMs: criticalSec * 1_000,
    },
  };
}
