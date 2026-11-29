import crypto from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, or, sql } from "drizzle-orm";
import {
  activitiesTable,
  agentsTable,
  appointmentsTable,
  businessesTable,
  callsTable,
  contactsTable,
  db as defaultDb,
  leadsTable,
  phoneNumbersTable,
  providerEventsTable,
} from "@workspace/db";
import { normalizePhone, samePhone, suppressContact } from "../lib/suppression";
import {
  extractRetellCall,
  hasTwilioSmsConfig,
  providerConfig,
  sendTwilioSms,
  type CalcomCredentialOverride,
  type RetellCredentialOverride,
  type TwilioCredentialOverride,
  verifyCalSignature,
  verifyRetellSignature,
  verifyTwilioSignature,
  verifyWebhookSignature,
} from "../lib/providers";
import { timezoneForPhoneNumber } from "../lib/areaCodeTimezones";
import {
  authenticateTenantApiKey,
  loadTenantProviderSecrets,
} from "../lib/security";
import { sha256Hex, timingSafeEqualString } from "../lib/crypto";
import {
  ConsentEvidenceError,
  describeConsent,
  normalizeConsentEvidence,
} from "../lib/consent";
import {
  dispatchQueuedCall,
  enqueueCallForLead,
  intakeIdempotencyKey,
} from "../lib/callQueue";
import { recordVoiceUsage, VOICE_COST_PER_MINUTE } from "../lib/usage";
import { reconcileCallAndBillUnderLock } from "../lib/callBilling";
import { tenantEventBus } from "../lib/eventBus";
import { callMonitorManager } from "../lib/callMonitor";
import { createWebhookLimiter } from "../middlewares/rateLimit";
import { classifyUrgency, getProfile, isOutOfArea, validateDetails } from "../lib/verticals";
import { sendBusinessAlertEmail } from "../lib/mailer";

const router: IRouter = Router();

// Provider callbacks arrive without an operator session, so the limiter
// runs before any signature check — a flood must be shed cheaply.
// Scoped to /webhooks: this router is mounted at the /api root, so a bare
// router.use(limiter) would also throttle every operator-console request.
router.use("/webhooks", createWebhookLimiter());

/**
 * Validates timestamp freshness to prevent webhook replay attacks.
 * Accepts Date, ISO string, or numeric epoch timestamp (seconds or milliseconds).
 * Returns true if the timestamp is within maxAgeSeconds (default 300s = 5m) of now.
 */
export function isTimestampFresh(
  timestamp: Date | string | number | undefined | null,
  maxAgeSeconds = 300,
): boolean {
  if (timestamp === undefined || timestamp === null || timestamp === "") {
    return false;
  }
  let time: number;
  if (typeof timestamp === "number") {
    time = timestamp > 1e11 ? timestamp : timestamp * 1000;
  } else if (timestamp instanceof Date) {
    time = timestamp.getTime();
  } else if (typeof timestamp === "string") {
    if (/^\d+$/.test(timestamp.trim())) {
      const num = Number(timestamp.trim());
      time = num > 1e11 ? num : num * 1000;
    } else {
      time = new Date(timestamp).getTime();
    }
  } else {
    return false;
  }

  if (!Number.isFinite(time) || Number.isNaN(time)) {
    return false;
  }

  const skewMs = Math.abs(Date.now() - time);
  return skewMs <= maxAgeSeconds * 1000;
}

// Overridable database handle — see lib/callQueue.ts for why the
// acceptance tests run against a real embedded PostgreSQL rather than a mock.
let db: typeof defaultDb = defaultDb;

export function __setWebhooksDb(next: typeof defaultDb): void {
  db = next;
}

export function __resetWebhooksDb(): void {
  db = defaultDb;
}

function rawBody(req: Request): Buffer {
  return (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
}

function eventId(req: Request, body: Record<string, unknown>, eventType?: string): string {
  const candidate =
    (typeof body.event_id === "string" && body.event_id) ||
    req.get("x-event-id") ||
    undefined;
  if (candidate) {
    return eventType && !candidate.startsWith(`${eventType}_`) ? `${eventType}_${candidate}` : candidate;
  }
  const prefix = eventType ? `${eventType}_` : "";
  if (typeof body.id === "string" && body.id) {
    return `${prefix}${body.id}`;
  }
  return `${prefix}${crypto.createHash("sha256").update(rawBody(req)).digest("hex")}`;
}

async function acceptProviderEvent(
  input: {
    businessId: string;
    provider: string;
    externalEventId: string;
    eventType: string;
    payload: Record<string, unknown>;
  },
  dbHandle: any = db,
): Promise<boolean> {
  const payloadHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(input.payload))
    .digest("hex");
  const [created] = await dbHandle
    .insert(providerEventsTable)
    .values({
      id: `event_${crypto.randomUUID().slice(0, 12)}`,
      businessId: input.businessId,
      provider: input.provider,
      externalEventId: input.externalEventId,
      payloadHash,
      eventType: input.eventType,
      payload: input.payload,
      processedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        providerEventsTable.businessId,
        providerEventsTable.provider,
        providerEventsTable.externalEventId,
      ],
      set: {
        eventType: input.eventType,
        payload: input.payload,
        payloadHash,
        processedAt: new Date(),
      },
      where: eq(providerEventsTable.eventType, "unmatched_webhook"),
    })
    .returning({ id: providerEventsTable.id });
  return Boolean(created);
}

function signatureFor(req: Request): string | undefined {
  return req.get("x-retell-signature") ?? req.get("x-leadsprint-signature");
}

function bearerOrApiKeyFrom(req: Request): string | undefined {
  const authHeader = req.get("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const headerKey = req.get("x-api-key")?.trim();
  if (headerKey) return headerKey;
  const legacyKey = req.get("x-leadsprint-key")?.trim();
  if (legacyKey && legacyKey.startsWith("ls_live_")) return legacyKey;
  return undefined;
}

/**
 * Optional key auth for no-code senders against a *tenant-specific* encrypted
 * intake webhook secret when INTAKE_ALLOW_KEY_AUTH=true. Never falls back to a
 * deployment-global secret.
 */
function tenantLegacyKeyAccepted(req: Request, tenantSecret: string | undefined): boolean {
  if (process.env["INTAKE_ALLOW_KEY_AUTH"] !== "true" || !tenantSecret) return false;
  const provided = req.get("x-leadsprint-key")?.trim();
  if (!provided) return false;
  return timingSafeEqualString(provided, tenantSecret);
}

type IntakeConsent = ReturnType<typeof normalizeConsentEvidence> & { evidenceText: string | null };

/**
 * Consent for an incoming lead. For Meta lead-ad leads a sender cannot simply
 * assert `consent_status: "valid"`: consent is valid only when the form's
 * explicit consent was given AND its wording and form id are present, and that
 * wording is kept as evidence. Anything less stays "unknown" and the safety
 * gate refuses to call. A source may still REVOKE. Every other source behaves
 * exactly as it always has.
 */
function resolveIntakeConsent(body: Record<string, unknown>, formId: string, consentText: string): IntakeConsent {
  if (body.source === "meta_lead_ads" && body.consent_status !== "revoked") {
    const source = formId ? `meta_lead_form:${formId}` : null;
    if (body.consent_given === true && consentText && formId) {
      return { consentStatus: "valid", consentSource: source, consentAt: new Date(), evidenceText: consentText };
    }
    return { consentStatus: "unknown", consentSource: source, consentAt: null, evidenceText: null };
  }
  return {
    ...normalizeConsentEvidence({ status: body.consent_status, source: body.consent_source, at: body.consent_at }),
    evidenceText: null,
  };
}

/**
 * Fire-and-forget: tells the client's owner about an emergency lead the moment
 * it arrives. Never awaited by intake and never allowed to fail it.
 */
function notifyEmergencyLead(
  req: Request,
  input: {
    to: string;
    businessName: string;
    name: string;
    phone: string;
    source: string;
    details: Record<string, string | number | boolean>;
    consentStatus: string;
    outOfArea: boolean;
  },
): void {
  const { details } = input;
  const place = [details.address, details.zip].filter((v) => v !== undefined && v !== "").join(" · ");
  const status = input.outOfArea
    ? "OUT OF SERVICE AREA: the AI will not call this lead. Please decide how to respond."
    : input.consentStatus === "valid"
      ? "The AI assistant is calling this lead now, or as soon as legal calling hours allow."
      : "No valid consent is recorded, so the AI will not call. Please contact the customer yourself.";
  const lines = [
    `EMERGENCY lead for ${input.businessName}`,
    `Name: ${input.name}`,
    `Phone: ${input.phone}`,
    `Problem: ${details.problem ?? "not provided"}`,
    `Service: ${details.service_type ?? "not provided"}`,
    `Where: ${place || "not provided"}`,
    `Source: ${input.source}`,
    status,
  ];
  Promise.resolve()
    .then(() => sendBusinessAlertEmail(input.to, `EMERGENCY lead: ${input.name}`, lines))
    .catch((err) => req.log?.warn?.({ err }, "Emergency lead email could not be sent"));
}

async function handleIntakeWebhook(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const paramBusinessId =
    typeof req.params.businessId === "string" ? req.params.businessId.trim() : "";
  const bodyBusinessId =
    typeof body.business_id === "string" ? body.business_id.trim() : "";
  const headerBusinessId = req.get("x-business-id")?.trim() ?? "";

  let businessId = "";
  let authenticatedVia: "api_key" | "hmac" | "legacy_key" | null = null;

  const rawApiKey = bearerOrApiKeyFrom(req);
  if (rawApiKey) {
    const keyAuth = await authenticateTenantApiKey(db, rawApiKey, "leads:intake");
    if (!keyAuth) {
      res.status(401).json({ error: "Invalid or expired API key" });
      return;
    }
    const requestedTenant = paramBusinessId || bodyBusinessId || headerBusinessId;
    if (requestedTenant && requestedTenant !== keyAuth.businessId) {
      res.status(403).json({ error: "API key is not authorized for the requested workspace" });
      return;
    }
    businessId = keyAuth.businessId;
    authenticatedVia = "api_key";
  } else {
    const candidateTenant = paramBusinessId || bodyBusinessId || headerBusinessId;
    if (!candidateTenant) {
      res.status(401).json({ error: "Tenant authentication required" });
      return;
    }
    let intakeSecrets: Record<string, string> | null = null;
    try {
      intakeSecrets = await loadTenantProviderSecrets(db, candidateTenant, "intake");
    } catch {
      res.status(401).json({ error: "Invalid intake signature" });
      return;
    }
    const tenantSecret = intakeSecrets?.webhook_secret;
    const sigHeader = signatureFor(req);
    const hmacValid = verifyWebhookSignature(rawBody(req), sigHeader, tenantSecret);
    if (hmacValid) {
      businessId = candidateTenant;
      authenticatedVia = "hmac";
    } else if (tenantLegacyKeyAccepted(req, tenantSecret)) {
      businessId = candidateTenant;
      authenticatedVia = "legacy_key";
    } else {
      res.status(401).json({ error: "Invalid intake signature" });
      return;
    }
  }

  const rawTimestamp = req.get("x-webhook-timestamp") ?? body.timestamp;
  if (authenticatedVia === "hmac") {
    if (rawTimestamp === undefined || rawTimestamp === null || rawTimestamp === "") {
      res.status(401).json({ error: "Webhook timestamp header (x-webhook-timestamp) or body.timestamp is required" });
      return;
    }
    if (!isTimestampFresh(rawTimestamp as string | number | Date, 300)) {
      res.status(400).json({ error: "Webhook timestamp expired" });
      return;
    }
  } else if (rawTimestamp !== undefined && rawTimestamp !== null && rawTimestamp !== "") {
    if (!isTimestampFresh(rawTimestamp as string | number | Date, 300)) {
      res.status(400).json({ error: "Webhook timestamp expired" });
      return;
    }
  }

  const [business] = await db.select().from(businessesTable).where(eq(businessesTable.id, businessId)).limit(1);
  if (!business) {
    res.status(404).json({ error: "Business not found" });
    return;
  }

  const market = (business.market === "IN" ? "IN" : "US") as "US" | "IN";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const rawPhone = typeof body.phone === "string" ? body.phone : "";
  const phone = rawPhone ? normalizePhone(rawPhone, market) : "";
  if (!businessId || !name || !phone) {
    res.status(400).json({ error: "business_id, name, and phone are required" });
    return;
  }

  const explicitEventId = req.get("x-event-id")?.trim() || req.get("x-webhook-id")?.trim();
  if (authenticatedVia === "hmac" || explicitEventId) {
    const replayId =
      explicitEventId ??
      sha256Hex(`${signatureFor(req) ?? ""}:${String(rawTimestamp)}:${rawBody(req).toString("utf8")}`);
    const freshEvent = await acceptProviderEvent({
      businessId,
      provider: "intake",
      externalEventId: replayId,
      eventType: "lead_intake",
      payload: body,
    });
    if (!freshEvent) {
      res.status(409).json({ error: "Duplicate webhook replay detected" });
      return;
    }
  }

  // Industry fields. Validated before anything is written, so a malformed
  // payload creates nothing.
  const detailsResult = validateDetails(body.details);
  if (!detailsResult.ok) {
    res.status(400).json({ error: detailsResult.error });
    return;
  }
  const details = detailsResult.details;
  if (body.consent_text !== undefined && (typeof body.consent_text !== "string" || body.consent_text.length > 1000)) {
    res.status(400).json({ error: "consent_text must be a string of at most 1000 characters." });
    return;
  }
  const dndStatus =
    body.dnd_status === "clear" || body.dnd_status === "registered" || body.dnd_status === "unknown"
      ? body.dnd_status
      : "unknown";
  const consentCategory =
    body.consent_category === "transactional" ||
      body.consent_category === "promotional" ||
      body.consent_category === "inquiry"
      ? body.consent_category
      : "inquiry";

  const consentText = typeof body.consent_text === "string" ? body.consent_text.trim() : "";
  const formId = typeof body.form_id === "string" ? body.form_id.trim().slice(0, 100) : "";
  const [existing] = await db.select({ id: contactsTable.id, phone: contactsTable.phone }).from(contactsTable).where(and(eq(contactsTable.businessId, businessId), samePhone(contactsTable.phone, rawPhone, market))).limit(1);
  if (existing) {
    // A lead source revoking consent for someone we already hold must take
    // effect. Previously the duplicate check returned first, so a
    // "consent_status: revoked" update was silently dropped and the person
    // stayed callable.
    if (body.consent_status === "revoked") {
      await suppressContact(db, { businessId, contactId: existing.id, phone: existing.phone, reason: "Consent revoked by lead source", source: "intake_revoked" });
      res.status(200).json({ accepted: true, reason: "consent_revoked", contact_id: existing.id });
      return;
    }
    res.status(200).json({ accepted: false, reason: "duplicate" });
    return;
  }
  // Launch gate: the signed intake payload must carry explicit consent
  // evidence. A lead with no recorded reason it is lawful to call lands as
  // "unknown" and is never dialed — the policy gate blocks it and the
  // console shows why. `consent_status: "valid"` without a
  // `consent_source` is rejected outright rather than silently downgraded,
  // so a miswired lead source is visible to whoever integrated it.
  let consent: IntakeConsent;
  try {
    consent = resolveIntakeConsent(body, formId, consentText);
  } catch (error) {
    if (error instanceof ConsentEvidenceError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    throw error;
  }

  const contactId = `contact_${crypto.randomUUID().slice(0, 12)}`;
  const leadId = `lead_${crypto.randomUUID().slice(0, 12)}`;
  await db.insert(contactsTable).values({
    id: contactId,
    businessId,
    name,
    phone,
    email: typeof body.email === "string" ? body.email : null,
    timezone: timezoneForPhoneNumber(phone, market),
    consentStatus: consent.consentStatus,
    consentSource: consent.consentSource,
    consentAt: consent.consentAt,
    consentEvidence: consent.evidenceText,
    dndStatus,
    consentCategory,
  });
  // Urgency and the service-area decision are made here, once, from the
  // workspace's profile; the engine itself never branches on an industry.
  const urgency = classifyUrgency(getProfile(business.vertical), { urgency: body.urgency, problem: details.problem });
  const outOfArea = isOutOfArea(business.serviceAreaZips ?? [], details);
  await db.insert(leadsTable).values({
    id: leadId,
    businessId,
    contactId,
    source: typeof body.source === "string" ? body.source : "webhook",
    campaign: typeof body.campaign === "string" ? body.campaign : "Inbound enquiry",
    project: typeof body.project === "string" ? body.project : "Configured project",
    propertyType: typeof body.property_type === "string" ? body.property_type : "Not specified",
    budgetLabel: typeof body.budget_label === "string" ? body.budget_label : "Not specified",
    location: typeof body.location === "string" ? body.location : "Not specified",
    timeline: typeof body.timeline === "string" ? body.timeline : "Not specified",
    intentScore: 50,
    score: "warm",
    status: "new",
    nextAction: outOfArea ? "Out of service area — review" : "Call lead",
    details,
    urgency,
  });
  await db.insert(activitiesTable).values({ id: `activity_${crypto.randomUUID().slice(0, 12)}`, businessId, type: "intake", title: `New lead received for ${name}`, detail: `Authenticated intake webhook accepted · ${describeConsent(consent)}` });
  if (outOfArea) {
    await db.insert(activitiesTable).values({
      id: `activity_${crypto.randomUUID().slice(0, 12)}`,
      businessId,
      type: "intake",
      title: `${name} is outside the service area`,
      detail: `ZIP ${String(details.zip ?? "from address")} is not in this business's service area, so no call was placed.`,
    });
  }
  if (urgency === "emergency" && business.notifyEmail) {
    notifyEmergencyLead(req, {
      to: business.notifyEmail,
      businessName: business.name,
      name,
      phone,
      source: typeof body.source === "string" ? body.source : "webhook",
      details,
      consentStatus: consent.consentStatus,
      outOfArea,
    });
  }

  // THE speed-to-lead step. Previously this webhook stopped at "lead
  // created" and a human had to open the console and press Call, which
  // makes the product an operator-assisted response desk, not LeadSprint.
  // Intake now creates one idempotent call job and dispatches it
  // immediately; the safety policy gate still runs inside
  // dispatchQueuedCall, so consent/suppression/quiet hours/attempt limits
  // and the kill switch are all enforced before any provider request.
  // A lead outside the business's service area is kept for review but never
  // queued: calling someone the company cannot serve wastes provider minutes.
  const queued = outOfArea
    ? null
    : await enqueueCallForLead({
      businessId,
      leadId,
      idempotencyKey: intakeIdempotencyKey(leadId),
      source: "intake",
    });

  let callState: { call_id?: string; status: string; detail?: string } = {
    status: "not_queued",
    ...(outOfArea ? { detail: "Outside the service area" } : {}),
  };
  if (queued) {
    const dispatch = await dispatchQueuedCall({ businessId, callId: queued.call.id });
    callState = {
      call_id: queued.call.id,
      status: dispatch.outcome,
      detail: dispatch.message,
    };
    if (dispatch.outcome !== "started") {
      // A call that could not be placed right now is not lost: the
      // workflow job stays queued and POST /api/cron/process-jobs retries
      // it under the same idempotency key. Non-retryable outcomes (e.g.
      // revoked consent) are already recorded as policy_blocked and are
      // operator-visible.
      req.log?.warn?.(
        { businessId, leadId, callId: queued.call.id, outcome: dispatch.outcome },
        "Intake call was not started immediately",
      );
    }
  }

  res.status(201).json({
    accepted: true,
    lead_id: leadId,
    consent_status: consent.consentStatus,
    urgency,
    call: callState,
  });
}

router.post("/webhooks/intake", handleIntakeWebhook);
router.post("/webhooks/intake/:businessId", handleIntakeWebhook);

function formatTranscriptObject(transcriptObject: unknown): string | null {
  if (!Array.isArray(transcriptObject) || transcriptObject.length === 0) return null;
  return transcriptObject
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      const t = item as Record<string, unknown>;
      const role =
        t.role === "agent" ? "Agent" : t.role === "user" ? "User" : String(t.role ?? "Speaker");
      const content = typeof t.content === "string" ? t.content : "";
      return `${role}: ${content}`;
    })
    .filter(Boolean)
    .join("\n");
}

function parseTranscriptText(transcriptText: string): Array<Record<string, unknown>> {
  const lines = transcriptText.split("\n");
  const turns: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(Agent|User|Caller|AI|Operator|System):\s*(.*)$/i);
    if (match) {
      const speaker = match[1].toLowerCase();
      const role =
        speaker === "agent" || speaker === "ai" || speaker === "operator" ? "agent" : "user";
      turns.push({ role, content: match[2] });
    } else {
      turns.push({ role: "system", content: trimmed });
    }
  }
  return turns;
}

export function extractTranscriptData(call: Record<string, unknown>): {
  transcript: string | null;
  transcriptJson: Array<Record<string, unknown>> | null;
} {
  let transcript = typeof call.transcript === "string" && call.transcript.trim() ? call.transcript.trim() : null;
  let transcriptJson: Array<Record<string, unknown>> | null = null;

  if (Array.isArray(call.transcript_object) && call.transcript_object.length > 0) {
    transcriptJson = call.transcript_object as Array<Record<string, unknown>>;
    if (!transcript) {
      transcript = formatTranscriptObject(transcriptJson);
    }
  } else if (Array.isArray(call.transcript_with_tool_calls) && call.transcript_with_tool_calls.length > 0) {
    transcriptJson = call.transcript_with_tool_calls as Array<Record<string, unknown>>;
  } else if (transcript) {
    const parsed = parseTranscriptText(transcript);
    if (parsed.length > 0) {
      transcriptJson = parsed;
    }
  }

  return { transcript, transcriptJson };
}

export function extractCallAnalysisData(call: Record<string, unknown>): {
  summary: string | null;
  user_sentiment: string | null;
  call_successful: boolean | null;
  call_outcome: string | null;
  custom_analysis_data: Record<string, unknown> | null;
  cost_cents: number | null;
} {
  const analysisObj = (call.call_analysis && typeof call.call_analysis === "object" ? call.call_analysis : {}) as Record<string, unknown>;
  const customData = (analysisObj.custom_analysis_data && typeof analysisObj.custom_analysis_data === "object"
    ? analysisObj.custom_analysis_data
    : (call.custom_analysis_data && typeof call.custom_analysis_data === "object" ? call.custom_analysis_data : null)) as Record<string, unknown> | null;

  const summary = typeof analysisObj.call_summary === "string" && analysisObj.call_summary.trim()
    ? analysisObj.call_summary.trim()
    : typeof call.call_summary === "string" && call.call_summary.trim()
      ? call.call_summary.trim()
      : typeof call.call_analysis === "string" && call.call_analysis.trim()
        ? call.call_analysis.trim()
        : typeof call.summary === "string" && call.summary.trim()
          ? call.summary.trim()
          : null;

  const user_sentiment = typeof analysisObj.user_sentiment === "string" && analysisObj.user_sentiment.trim()
    ? analysisObj.user_sentiment.trim()
    : typeof call.user_sentiment === "string" && call.user_sentiment.trim()
      ? call.user_sentiment.trim()
      : null;

  const call_successful = typeof analysisObj.call_successful === "boolean"
    ? analysisObj.call_successful
    : typeof call.call_successful === "boolean"
      ? call.call_successful
      : null;

  const call_outcome = typeof analysisObj.call_outcome === "string" && analysisObj.call_outcome.trim()
    ? analysisObj.call_outcome.trim()
    : typeof customData?.qualification_outcome === "string" && customData.qualification_outcome.trim()
      ? customData.qualification_outcome.trim()
      : typeof customData?.outcome === "string" && customData.outcome.trim()
        ? customData.outcome.trim()
        : typeof call.outcome === "string" && call.outcome.trim() && call.outcome !== "Queued"
          ? call.outcome.trim()
          : null;

  let cost_cents: number | null = null;
  if (typeof call.cost_cents === "number" && Number.isFinite(call.cost_cents)) {
    cost_cents = call.cost_cents;
  } else if (typeof analysisObj.cost_cents === "number" && Number.isFinite(analysisObj.cost_cents)) {
    cost_cents = analysisObj.cost_cents;
  } else if (typeof call.call_cost === "number" && Number.isFinite(call.call_cost)) {
    cost_cents = Math.round(call.call_cost * 100);
  } else if (call.call_cost && typeof call.call_cost === "object") {
    const cc = call.call_cost as Record<string, unknown>;
    if (typeof cc.combined_cost === "number") cost_cents = Math.round(cc.combined_cost * 100);
    else if (typeof cc.total_cost === "number") cost_cents = Math.round(cc.total_cost * 100);
  }

  return {
    summary,
    user_sentiment,
    call_successful,
    call_outcome,
    custom_analysis_data: customData,
    cost_cents,
  };
}

router.post("/webhooks/retell", async (req, res): Promise<void> => {
  const config = providerConfig();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const call = extractRetellCall(body);
  const callId = typeof call.call_id === "string" ? call.call_id : "";
  if (!callId) {
    res.status(400).json({ error: "call.call_id is required" });
    return;
  }

  const rawDirection = typeof call.direction === "string"
    ? call.direction
    : typeof call.call_type === "string" && call.call_type.startsWith("inbound")
      ? "inbound"
      : "outbound";
  const metadata = (call.metadata && typeof call.metadata === "object" ? call.metadata : {}) as Record<string, unknown>;
  const metadataBusinessId = typeof metadata.business_id === "string" && metadata.business_id.trim()
    ? metadata.business_id.trim()
    : null;

  const rawTo = typeof call.to_number === "string" ? call.to_number : "";
  const rawFrom = typeof call.from_number === "string" ? call.from_number : "";
  const normTo = rawTo ? normalizePhone(rawTo) : "";
  const normFrom = rawFrom ? normalizePhone(rawFrom) : "";

  // 1. Check if call already exists in callsTable
  const [existingCall] = await db
    .select()
    .from(callsTable)
    .where(and(eq(callsTable.provider, "Retell"), eq(callsTable.providerCallId, callId)))
    .limit(1);

  let resolvedBusinessId: string | null = null;
  let matchedPhone: typeof phoneNumbersTable.$inferSelect | null = null;
  let callDirection: "inbound" | "outbound" = rawDirection === "inbound" ? "inbound" : "outbound";
  let counterpartyNumber = callDirection === "inbound" ? normFrom : normTo;
  let isUnmatchedOrphan = false;

  if (existingCall) {
    if (metadataBusinessId && metadataBusinessId !== existingCall.businessId) {
      // Call does not belong to the metadata workspace; treat as unmatched for that workspace
      resolvedBusinessId = metadataBusinessId;
      isUnmatchedOrphan = true;
    } else {
      resolvedBusinessId = existingCall.businessId;
      callDirection = existingCall.direction === "inbound" ? "inbound" : "outbound";
      counterpartyNumber = callDirection === "inbound" ? normFrom : normTo;
    }
  } else {
    // 2. Resolve via provisioned phone number in phoneNumbersTable
    const candidateNumbers = Array.from(new Set([normTo, normFrom].filter(Boolean)));
    const matchedPhoneNumbers = candidateNumbers.length > 0
      ? await db
        .select()
        .from(phoneNumbersTable)
        .where(or(...candidateNumbers.map((n) => eq(phoneNumbersTable.e164Number, n))))
      : [];

    const distinctTenants = Array.from(new Set(matchedPhoneNumbers.map((p) => p.businessId)));
    if (distinctTenants.length > 1) {
      res.status(409).json({ error: "Ambiguous phone number attribution across multiple workspaces" });
      return;
    }

    if (matchedPhoneNumbers.length >= 1) {
      // If one matches exactly according to direction, prefer that; otherwise pick matching record
      if (callDirection === "inbound") {
        matchedPhone = matchedPhoneNumbers.find((p) => p.e164Number === normTo) ?? matchedPhoneNumbers[0];
        if (matchedPhone.e164Number === normFrom && matchedPhone.e164Number !== normTo) {
          callDirection = "outbound";
        }
      } else {
        matchedPhone = matchedPhoneNumbers.find((p) => p.e164Number === normFrom) ?? matchedPhoneNumbers[0];
        if (matchedPhone.e164Number === normTo && matchedPhone.e164Number !== normFrom) {
          callDirection = "inbound";
        }
      }
      counterpartyNumber = callDirection === "inbound" ? normFrom : normTo;
      resolvedBusinessId = matchedPhone.businessId;

      if (metadataBusinessId && metadataBusinessId !== resolvedBusinessId) {
        res.status(403).json({ error: "Tenant metadata does not match phone number ownership" });
        return;
      }
    } else {
      // No phone number matched in phoneNumbersTable.
      // If metadata.business_id was provided, check if it's an unmatched call for an existing business
      if (metadataBusinessId) {
        resolvedBusinessId = metadataBusinessId;
        isUnmatchedOrphan = true;
      } else {
        res.status(404).json({ error: "Unknown phone number" });
        return;
      }
    }
  }

  // 3. Verify business exists
  const [business] = await db
    .select({ id: businessesTable.id, market: businessesTable.market })
    .from(businessesTable)
    .where(eq(businessesTable.id, resolvedBusinessId))
    .limit(1);

  if (!business) {
    res.status(404).json({ error: "Unknown business_id" });
    return;
  }

  // 4. Verify Retell HMAC signature using resolved tenant's credentials
  let tenantRetell: RetellCredentialOverride | null = null;
  try {
    tenantRetell = (await loadTenantProviderSecrets(db, resolvedBusinessId, "retell")) as RetellCredentialOverride | null;
  } catch {
    res.status(401).json({ error: "Invalid Retell signature" });
    return;
  }

  const webhookKey =
    tenantRetell?.webhook_secret ??
    tenantRetell?.api_key ??
    config.retell.webhookSecret ??
    config.retell.apiKey;

  if (!verifyRetellSignature(rawBody(req), req.get("x-retell-signature"), webhookKey)) {
    res.status(401).json({ error: "Invalid Retell signature" });
    return;
  }

  const eventType = typeof body.event === "string" ? body.event : "call_update";
  const rawExtEventId = eventId(req, body, eventType);

  // 5. Handle unmatched orphan calls (no call row and no provisioned phone number matched)
  if (isUnmatchedOrphan) {
    const payloadHash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
    await db
      .insert(providerEventsTable)
      .values({
        id: `event_${crypto.randomUUID().slice(0, 12)}`,
        businessId: resolvedBusinessId,
        provider: "Retell",
        externalEventId: rawExtEventId,
        payloadHash,
        eventType: "unmatched_webhook",
        payload: {
          ...body,
          unmatched_call_id: callId,
          received_at: new Date().toISOString(),
        },
        processedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [
          providerEventsTable.businessId,
          providerEventsTable.provider,
          providerEventsTable.externalEventId,
        ],
        set: {
          payload: sql`jsonb_set(${providerEventsTable.payload}, '{latest_retry_at}', to_jsonb(${new Date().toISOString()}::text))`,
        },
        where: eq(providerEventsTable.eventType, "unmatched_webhook"),
      });

    res.status(202).json({ accepted: true, status: "unmatched", billed: false });
    return;
  }

  // 6. Resolve associated agent
  let resolvedAgentId: string | null = null;
  if (typeof call.agent_id === "string" && call.agent_id) {
    const [matchingAgent] = await db
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(and(eq(agentsTable.businessId, resolvedBusinessId), eq(agentsTable.retellAgentId, call.agent_id)))
      .limit(1);
    if (matchingAgent) {
      resolvedAgentId = matchingAgent.id;
    }
  }
  if (!resolvedAgentId && matchedPhone) {
    resolvedAgentId = (callDirection === "inbound" ? matchedPhone.inboundAgentId : matchedPhone.outboundAgentId) ?? null;
  }

  let reconcileResult: {
    billed: boolean;
    status: string;
    callId?: string;
    isTerminal?: boolean;
    transferDestination?: string;
  } = {
    billed: false,
    status: "unmatched",
  };

  await db.transaction(async (tx) => {
    // Check if call row already exists
    let [callRow] = await tx
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, resolvedBusinessId), eq(callsTable.providerCallId, callId)))
      .for("update");

    if (!callRow) {
      const market = business.market === "IN" ? "IN" : "US";
      const customerPhone = counterpartyNumber ? normalizePhone(counterpartyNumber, market) : "";

      let contactId: string;
      let leadId: string;

      if (customerPhone) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${resolvedBusinessId} || ':' || ${customerPhone}))`);
        const [existingContact] = await tx
          .select()
          .from(contactsTable)
          .where(and(eq(contactsTable.businessId, resolvedBusinessId), eq(contactsTable.phone, customerPhone)))
          .limit(1);

        if (existingContact) {
          contactId = existingContact.id;
        } else {
          contactId = `contact_${crypto.randomUUID().slice(0, 12)}`;
          const callerName =
            typeof metadata.customer_name === "string" && metadata.customer_name.trim()
              ? metadata.customer_name.trim()
              : typeof metadata.name === "string" && metadata.name.trim()
                ? metadata.name.trim()
                : typeof call.customer_name === "string" && call.customer_name.trim()
                  ? call.customer_name.trim()
                  : callDirection === "inbound"
                    ? `Inbound Caller ${customerPhone.slice(-4)}`
                    : `Contact ${customerPhone.slice(-4)}`;
          await tx.insert(contactsTable).values({
            id: contactId,
            businessId: resolvedBusinessId,
            name: callerName,
            phone: customerPhone,
            timezone: timezoneForPhoneNumber(customerPhone, market),
            consentStatus: "unknown",
            consentCategory: "inquiry",
            consentSource: callDirection === "inbound" ? "inbound_call" : "retell_call",
            dndStatus: "unknown",
          });
        }
      } else {
        contactId = `contact_${crypto.randomUUID().slice(0, 12)}`;
        await tx.insert(contactsTable).values({
          id: contactId,
          businessId: resolvedBusinessId,
          name: "Anonymous Caller",
          phone: "unknown",
          consentStatus: "unknown",
          consentCategory: "inquiry",
          consentSource: "inbound_call",
          dndStatus: "unknown",
        });
      }

      const [existingLead] = await tx
        .select()
        .from(leadsTable)
        .where(and(eq(leadsTable.businessId, resolvedBusinessId), eq(leadsTable.contactId, contactId)))
        .orderBy(desc(leadsTable.createdAt))
        .limit(1);

      if (existingLead) {
        leadId = existingLead.id;
      } else {
        leadId = `lead_${crypto.randomUUID().slice(0, 12)}`;
        await tx.insert(leadsTable).values({
          id: leadId,
          businessId: resolvedBusinessId,
          contactId,
          source: callDirection === "inbound" ? "Retell Inbound" : "Retell Outbound",
          campaign: "Voice",
          project: "General Inquiry",
          propertyType: "Not specified",
          budgetLabel: "Not specified",
          location: "Not specified",
          timeline: "Not specified",
          intentScore: 50,
          score: "warm",
          status: "contacted",
          nextAction: "Review call recording & notes",
        });
      }

      const startTimestampMs = typeof call.start_timestamp === "number" ? call.start_timestamp : undefined;
      const endTimestampMs = typeof call.end_timestamp === "number" ? call.end_timestamp : undefined;
      const durationMs = typeof call.duration_ms === "number" ? call.duration_ms : undefined;
      const disconnectionReason = typeof call.disconnection_reason === "string" ? call.disconnection_reason : undefined;
      const incomingDurationSec = typeof durationMs === "number" ? Math.max(0, Math.round(durationMs / 1000)) : null;

      const initialTranscriptData = extractTranscriptData(call);
      const initialAnalysisData = extractCallAnalysisData(call);

      let initialStatus = "in_progress";
      if (eventType === "call_started") {
        initialStatus = "in_progress";
      } else if (eventType === "call_ended" || eventType === "call_analyzed") {
        const isFailedReason = disconnectionReason && [
          "dial_failed", "dial_busy", "dial_no_answer", "invalid_number", "error", "voicemail_reached"
        ].includes(disconnectionReason);
        initialStatus = isFailedReason ? "failed" : "completed";
      }

      const newCallId = `call_${crypto.randomUUID().slice(0, 12)}`;
      await tx
        .insert(callsTable)
        .values({
          id: newCallId,
          businessId: resolvedBusinessId,
          contactId,
          leadId,
          provider: "Retell",
          providerCallId: callId,
          idempotencyKey: `retell_${callId}`,
          status: initialStatus,
          direction: callDirection,
          callerNumber: normFrom || null,
          destinationNumber: normTo || null,
          agentId: resolvedAgentId,
          phoneNumberId: matchedPhone?.id ?? null,
          startedAt: startTimestampMs ? new Date(startTimestampMs) : new Date(),
          connectedAt: startTimestampMs ? new Date(startTimestampMs) : null,
          endedAt: endTimestampMs ? new Date(endTimestampMs) : (initialStatus === "completed" || initialStatus === "failed" ? new Date() : null),
          durationSeconds: incomingDurationSec,
          summary: initialAnalysisData.summary ?? (typeof call.call_analysis === "string" ? call.call_analysis : "Retell call recorded."),
          outcome: initialAnalysisData.call_outcome ?? "Queued",
          disconnectionReason: disconnectionReason ?? null,
          transcript: initialTranscriptData.transcript,
          transcriptJson: initialTranscriptData.transcriptJson,
          recordingUrl: typeof call.recording_url === "string" ? call.recording_url : null,
          metadata: {
            retell_agent_id: call.agent_id ?? null,
            call_analysis: { ...initialAnalysisData },
            ...metadata,
          },
        })
        .onConflictDoNothing({
          target: [callsTable.businessId, callsTable.provider, callsTable.providerCallId],
        });

      const [locked] = await tx
        .select()
        .from(callsTable)
        .where(and(eq(callsTable.businessId, resolvedBusinessId), eq(callsTable.providerCallId, callId)))
        .for("update");
      callRow = locked!;
    }

    const accepted = await acceptProviderEvent(
      {
        businessId: resolvedBusinessId,
        provider: "Retell",
        externalEventId: rawExtEventId,
        eventType,
        payload: body,
      },
      tx,
    );

    if (!accepted) {
      reconcileResult = { billed: false, status: callRow.status, callId: callRow.id };
      return;
    }

    const startTimestampMs = typeof call.start_timestamp === "number" ? call.start_timestamp : undefined;
    const endTimestampMs = typeof call.end_timestamp === "number" ? call.end_timestamp : undefined;
    const durationMs = typeof call.duration_ms === "number" ? call.duration_ms : undefined;
    const disconnectionReason = typeof call.disconnection_reason === "string" ? call.disconnection_reason : undefined;

    if (eventType === "call_started") {
      const isTerminal = callRow.status === "completed" || callRow.status === "failed";
      if (!isTerminal && callRow.status !== "in_progress") {
        await tx
          .update(callsTable)
          .set({
            status: "in_progress",
            startedAt: callRow.startedAt ?? (startTimestampMs ? new Date(startTimestampMs) : new Date()),
            connectedAt: callRow.connectedAt ?? (startTimestampMs ? new Date(startTimestampMs) : new Date()),
          })
          .where(eq(callsTable.id, callRow.id));
        callRow.status = "in_progress";
      }
      reconcileResult = { billed: false, status: callRow.status, callId: callRow.id, isTerminal: false };
    } else if (eventType === "transcript_updated") {
      const transcriptData = extractTranscriptData(call);
      if (transcriptData.transcript || transcriptData.transcriptJson) {
        await tx
          .update(callsTable)
          .set({
            transcript: transcriptData.transcript ?? callRow.transcript,
            transcriptJson: transcriptData.transcriptJson ?? callRow.transcriptJson,
          })
          .where(eq(callsTable.id, callRow.id));
      }
      reconcileResult = { billed: false, status: callRow.status, callId: callRow.id, isTerminal: false };
    } else {
      const transcriptData = extractTranscriptData(call);
      const analysisData = extractCallAnalysisData(call);
      const res = await reconcileCallAndBillUnderLock(tx, {
        callId: callRow.id,
        businessId: resolvedBusinessId,
        providerStatus: typeof call.call_status === "string" ? call.call_status : undefined,
        startTimestampMs,
        endTimestampMs,
        durationMs,
        disconnectionReason,
        transcript: transcriptData.transcript,
        transcriptJson: transcriptData.transcriptJson,
        recordingUrl: typeof call.recording_url === "string" ? call.recording_url : undefined,
        analysis: analysisData.summary,
        analysisData,
        sourceEvent: `webhook:${eventType}`,
      });

      if (typeof call.recording_url === "string" && !callRow.recordingUrl) {
        await tx
          .update(callsTable)
          .set({ recordingUrl: call.recording_url })
          .where(eq(callsTable.id, callRow.id));
      }

      const isTerminal = res.status === "completed" || res.status === "failed";
      reconcileResult = { billed: res.billed, status: res.status, callId: callRow.id, isTerminal };
    }

    // Transfer lifecycle events
    const rawDest = (
      typeof body.transfer_destination === "string"
        ? body.transfer_destination
        : typeof call.transfer_to_number === "string"
          ? call.transfer_to_number
          : ""
    ).trim();
    const transferDestination =
      rawDest && /^\+?[0-9()\s.-]{7,25}$/.test(rawDest) ? rawDest.slice(0, 32) : undefined;
    reconcileResult.transferDestination = transferDestination;

    const existingMetadata = ((callRow.metadata ?? {}) as Record<string, unknown>);
    const currentTransferState = typeof existingMetadata.transfer_state === "string" ? existingMetadata.transfer_state : null;

    if (eventType === "transfer_started") {
      if (!currentTransferState || currentTransferState === "transfer_started") {
        const nextMetadata = {
          ...existingMetadata,
          transfer_state: "transfer_started",
          transfer_destination: transferDestination ?? existingMetadata.transfer_destination ?? null,
          transfer_started_at: new Date().toISOString(),
        };
        await tx
          .update(callsTable)
          .set({ metadata: nextMetadata })
          .where(and(eq(callsTable.id, callRow.id), eq(callsTable.businessId, resolvedBusinessId)));

        await tx.insert(activitiesTable).values({
          id: `activity_${crypto.randomUUID().slice(0, 12)}`,
          businessId: resolvedBusinessId,
          type: "call",
          title: "Warm transfer initiated",
          detail: `Call ${callId}: AI initiated transfer to human operator${transferDestination ? ` (${transferDestination})` : ""}. Waiting for answer.`,
        });
      }
    } else if (eventType === "transfer_bridged") {
      if (currentTransferState !== "transfer_ended") {
        const nextMetadata = {
          ...existingMetadata,
          transfer_state: "transfer_bridged",
          transfer_destination: transferDestination ?? existingMetadata.transfer_destination ?? null,
          transfer_bridged_at: new Date().toISOString(),
        };
        await tx
          .update(callsTable)
          .set({
            metadata: nextMetadata,
            transferred: true,
          })
          .where(and(eq(callsTable.id, callRow.id), eq(callsTable.businessId, resolvedBusinessId)));

        await tx.insert(activitiesTable).values({
          id: `activity_${crypto.randomUUID().slice(0, 12)}`,
          businessId: resolvedBusinessId,
          type: "call",
          title: "Warm transfer connected",
          detail: `Call ${callId}: Human operator answered and bridged with caller${transferDestination ? ` (${transferDestination})` : ""}.`,
        });
      }
    } else if (eventType === "transfer_cancelled") {
      if (currentTransferState !== "transfer_bridged" && currentTransferState !== "transfer_ended") {
        const nextMetadata = {
          ...existingMetadata,
          transfer_state: "transfer_cancelled",
          transfer_cancelled_at: new Date().toISOString(),
          transfer_cancelled_reason: disconnectionReason ?? "transfer_cancelled",
        };
        await tx
          .update(callsTable)
          .set({ metadata: nextMetadata })
          .where(and(eq(callsTable.id, callRow.id), eq(callsTable.businessId, resolvedBusinessId)));

        await tx.insert(activitiesTable).values({
          id: `activity_${crypto.randomUUID().slice(0, 12)}`,
          businessId: resolvedBusinessId,
          type: "message",
          title: "Transfer unsuccessful",
          detail: `Call ${callId}: Warm transfer did not connect (${disconnectionReason ?? "unanswered or cancelled"}).`,
        });
        await tx
          .update(leadsTable)
          .set({
            nextAction: "Call back — transfer to human did not connect",
            updatedAt: new Date(),
          })
          .where(and(eq(leadsTable.id, callRow.leadId), eq(leadsTable.businessId, resolvedBusinessId)));
      }
    } else if (eventType === "transfer_ended") {
      const nextMetadata = {
        ...existingMetadata,
        transfer_state: "transfer_ended",
        transfer_ended_at: new Date().toISOString(),
      };
      await tx
        .update(callsTable)
        .set({ metadata: nextMetadata })
        .where(and(eq(callsTable.id, callRow.id), eq(callsTable.businessId, resolvedBusinessId)));

      await tx.insert(activitiesTable).values({
        id: `activity_${crypto.randomUUID().slice(0, 12)}`,
        businessId: resolvedBusinessId,
        type: "call",
        title: "Transferred call ended",
        detail: `Call ${callId}: Human operator conversation concluded.`,
      });
    }

    const transferAttempted = call.transfer_attempted === true || typeof call.transfer_to_number === "string" || eventType === "transfer_started";
    const transferSucceeded = call.transferred === true || call.transfer_successful === true || currentTransferState === "transfer_bridged";
    const failedTransferReasons = ["dial_failed", "dial_no_answer", "dial_busy", "voicemail_reached", "transfer_failed"];
    const transferFailed = eventType === "call_ended" && transferAttempted && !transferSucceeded && (disconnectionReason ? failedTransferReasons.includes(disconnectionReason) : true);

    if (transferFailed && currentTransferState !== "transfer_cancelled") {
      await tx.insert(activitiesTable).values({
        id: `activity_${crypto.randomUUID().slice(0, 12)}`,
        businessId: resolvedBusinessId,
        type: "message",
        title: "Transfer failed — message captured",
        detail: `Call ${callId}: human transfer did not connect (${disconnectionReason ?? "unknown reason"}). Caller's message/callback request needs manual follow-up.`,
      });
      await tx
        .update(leadsTable)
        .set({
          nextAction: "Call back — transfer to human did not connect",
          updatedAt: new Date(),
        })
        .where(and(eq(leadsTable.id, callRow.leadId), eq(leadsTable.businessId, resolvedBusinessId)));
    }
  });

  // Notify real-time subscribers via tenant event bus & monitor manager
  if (reconcileResult.callId && resolvedBusinessId) {
    const isTransferEvent = eventType.startsWith("transfer_");
    const transferState = isTransferEvent ? eventType : undefined;
    const transferDest = reconcileResult.transferDestination;

    tenantEventBus.broadcast(resolvedBusinessId, "call_update", {
      id: reconcileResult.callId,
      status: reconcileResult.status,
      ...(isTransferEvent ? { transfer_state: transferState, transfer_destination: transferDest } : {}),
    });

    if (isTransferEvent) {
      callMonitorManager.notifyTransferEvent({
        callId: reconcileResult.callId,
        businessId: resolvedBusinessId,
        transferStatus: eventType as any,
        destination: transferDest,
        reason: typeof call.disconnection_reason === "string" ? call.disconnection_reason : undefined,
      });
    }
  }

  res.status(202).json({ accepted: true, status: reconcileResult.status, billed: reconcileResult.billed });
});

router.post("/webhooks/twilio/status", async (req, res): Promise<void> => {
  const config = providerConfig();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const callId = typeof body.CallSid === "string" ? body.CallSid : "";
  const businessId =
    (typeof body.BusinessId === "string" && body.BusinessId) ||
    (typeof req.query.businessId === "string" && req.query.businessId) ||
    "";

  let tenantTwilio: TwilioCredentialOverride | null = null;
  if (businessId) {
    try {
      tenantTwilio = (await loadTenantProviderSecrets(db, businessId, "twilio")) as TwilioCredentialOverride | null;
    } catch {
      res.status(401).json({ error: "Invalid Twilio signature" });
      return;
    }
  }

  const twilioAuthToken = tenantTwilio?.auth_token ?? config.twilio.authToken;
  const twilioWebhookSecret = tenantTwilio?.webhook_secret ?? config.twilio.webhookSecret;
  const twilioSignatureValid = verifyTwilioSignature(
    `${req.protocol}://${req.get("host")}${req.originalUrl}`,
    body,
    req.get("x-twilio-signature"),
    twilioAuthToken,
  );
  const signedBodyValid = verifyWebhookSignature(rawBody(req), signatureFor(req), twilioWebhookSecret);
  if (!twilioSignatureValid && !signedBodyValid) {
    res.status(401).json({ error: "Invalid Twilio signature" });
    return;
  }
  const rawTwilioTs = req.get("x-twilio-timestamp") ?? req.get("x-webhook-timestamp");
  if (rawTwilioTs !== undefined && rawTwilioTs !== null && rawTwilioTs !== "") {
    if (!isTimestampFresh(rawTwilioTs, 300)) {
      res.status(401).json({ error: "Stale Twilio webhook timestamp" });
      return;
    }
  }
  if (!callId || !businessId) {
    res.status(400).json({ error: "CallSid and a business-scoped callback (businessId) are required" });
    return;
  }
  // Calls are persisted before any provider work, so the CallSid must
  // already exist for THIS business. Rejecting unknown pairs keeps a
  // misconfigured (or foreign) callback from writing provider events or
  // call state into the wrong tenant.
  const [callRow] = await db
    .select({ id: callsTable.id })
    .from(callsTable)
    .where(and(eq(callsTable.businessId, businessId), eq(callsTable.providerCallId, callId)))
    .limit(1);
  if (!callRow) {
    res.status(400).json({ error: "CallSid must match a known LeadSprint call for this business" });
    return;
  }
  const accepted = await acceptProviderEvent({ businessId, provider: "Twilio", externalEventId: eventId(req, body), eventType: typeof body.CallStatus === "string" ? body.CallStatus : "status", payload: body });
  if (accepted) {
    const status = typeof body.CallStatus === "string" ? body.CallStatus : "unknown";
    await db.update(callsTable).set({
      providerCallId: callId,
      status: status === "completed" ? "completed" : status === "failed" || status === "busy" || status === "no-answer" ? "failed" : "in_progress",
      endedAt: status === "completed" || status === "failed" || status === "busy" || status === "no-answer" ? new Date() : undefined,
      errorState: status === "failed" || status === "busy" || status === "no-answer" ? `Twilio reported ${status}` : undefined,
    }).where(and(eq(callsTable.businessId, businessId), eq(callsTable.providerCallId, callId)));
  }
  res.status(202).json({ accepted: true, duplicate: !accepted });
});

router.post("/webhooks/calcom", async (req, res): Promise<void> => {
  const config = providerConfig();
  const body = (req.body ?? {}) as Record<string, unknown>;
  // Cal.com's real webhook envelope is { triggerEvent, createdAt, payload }.
  const payload = (body.payload && typeof body.payload === "object" ? body.payload : {}) as Record<string, unknown>;
  const metadata = (payload.metadata && typeof payload.metadata === "object" ? payload.metadata : {}) as Record<string, unknown>;
  const businessId = typeof metadata.business_id === "string" ? metadata.business_id : "";

  let tenantCalcom: CalcomCredentialOverride | null = null;
  let tenantHasCredentials = false;
  if (businessId) {
    try {
      tenantCalcom = (await loadTenantProviderSecrets(db, businessId, "calcom")) as CalcomCredentialOverride | null;
      if (tenantCalcom !== null) {
        tenantHasCredentials = true;
      }
    } catch {
      res.status(401).json({ error: "Invalid Cal.com signature" });
      return;
    }
  }

  // If a tenant credential record exists, verify signatures ONLY with that tenant's decrypted webhook_secret.
  // If the secret is missing or empty, fail closed (never fall back to global secret).
  // Use global platform secret ONLY when no tenant Cal.com credential record exists at all.
  const calcomSecret = tenantHasCredentials
    ? (tenantCalcom?.webhook_secret?.trim() || undefined)
    : config.calcom.webhookSecret;

  if (!calcomSecret || !verifyCalSignature(rawBody(req), req.get("x-cal-signature-256"), calcomSecret)) {
    res.status(401).json({ error: "Invalid Cal.com signature" });
    return;
  }
  if (!isTimestampFresh(body.createdAt as string | undefined, 300)) {
    res.status(401).json({ error: "Stale Cal.com webhook timestamp" });
    return;
  }
  if (!businessId) {
    res.status(400).json({ error: "payload.metadata.business_id is required" });
    return;
  }
  const [business] = await db.select({ id: businessesTable.id }).from(businessesTable).where(eq(businessesTable.id, businessId)).limit(1);
  if (!business) {
    res.status(404).json({ error: "Unknown business_id" });
    return;
  }
  const triggerEvent = typeof body.triggerEvent === "string" ? body.triggerEvent : "booking";
  const rawExtEventId = eventId(req, body, triggerEvent);

  const newUid =
    typeof payload.uid === "string"
      ? payload.uid.trim()
      : typeof payload.bookingId !== "undefined"
        ? String(payload.bookingId).trim()
        : "";

  const rescheduleUid =
    typeof payload.rescheduleUid === "string" && payload.rescheduleUid.trim()
      ? payload.rescheduleUid.trim()
      : typeof (payload as any).rescheduledFrom === "string" && (payload as any).rescheduledFrom.trim()
        ? (payload as any).rescheduledFrom.trim()
        : undefined;

  const targetExternalId = triggerEvent === "BOOKING_RESCHEDULED" ? (rescheduleUid ?? newUid) : newUid;

  let reconcileResult: { accepted: boolean; duplicate: boolean; status: string } = {
    accepted: true,
    duplicate: false,
    status: "processed",
  };

  await db.transaction(async (tx) => {
    // 1. If targetExternalId is present and event modifies an appointment, query the appointment row with lock
    if (targetExternalId && (triggerEvent === "BOOKING_RESCHEDULED" || triggerEvent === "BOOKING_CANCELLED")) {
      const matchCondition =
        triggerEvent === "BOOKING_RESCHEDULED" && rescheduleUid
          ? or(
            eq(appointmentsTable.externalId, rescheduleUid),
            eq(appointmentsTable.externalId, newUid),
          )
          : eq(appointmentsTable.externalId, targetExternalId);

      const [appointment] = await tx
        .select()
        .from(appointmentsTable)
        .where(
          and(
            eq(appointmentsTable.businessId, businessId),
            matchCondition,
          ),
        )
        .for("update");

      if (!appointment) {
        // Unmatched path: appointment does not exist under this tenant.
        // Store as unmatched_webhook with payload; on conflict (redelivery), safely update latest_retry_at.
        const payloadHash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
        await tx
          .insert(providerEventsTable)
          .values({
            id: `event_${crypto.randomUUID().slice(0, 12)}`,
            businessId,
            provider: "Cal.com",
            externalEventId: rawExtEventId,
            payloadHash,
            eventType: "unmatched_webhook",
            payload: {
              ...body,
              unmatched_external_id: targetExternalId,
              received_at: new Date().toISOString(),
            },
            processedAt: null,
          })
          .onConflictDoUpdate({
            target: [
              providerEventsTable.businessId,
              providerEventsTable.provider,
              providerEventsTable.externalEventId,
            ],
            set: {
              payload: sql`jsonb_set(${providerEventsTable.payload}, '{latest_retry_at}', to_jsonb(${new Date().toISOString()}::text))`,
            },
            where: eq(providerEventsTable.eventType, "unmatched_webhook"),
          });

        reconcileResult = { accepted: true, duplicate: false, status: "unmatched" };
        return;
      }

      // Appointment row exists: record provider event idempotency under transaction
      const accepted = await acceptProviderEvent(
        {
          businessId,
          provider: "Cal.com",
          externalEventId: rawExtEventId,
          eventType: triggerEvent,
          payload: body,
        },
        tx,
      );

      if (!accepted) {
        // Duplicate delivery of an already processed event
        reconcileResult = { accepted: true, duplicate: true, status: appointment.status };
        return;
      }

      if (triggerEvent === "BOOKING_CANCELLED") {
        await tx
          .update(appointmentsTable)
          .set({ status: "cancelled" })
          .where(
            and(
              eq(appointmentsTable.id, appointment.id),
              eq(appointmentsTable.businessId, businessId),
            ),
          );
        reconcileResult = { accepted: true, duplicate: false, status: "cancelled" };
      } else if (triggerEvent === "BOOKING_RESCHEDULED") {
        const rawStart = typeof payload.startTime === "string" ? payload.startTime : undefined;
        const rawEnd = typeof payload.endTime === "string" ? payload.endTime : undefined;
        const parsedStart = rawStart ? new Date(rawStart) : null;
        const parsedEnd = rawEnd ? new Date(rawEnd) : null;

        const validDates =
          parsedStart !== null &&
          parsedEnd !== null &&
          !isNaN(parsedStart.getTime()) &&
          !isNaN(parsedEnd.getTime());
        const validOrder = validDates && parsedEnd!.getTime() > parsedStart!.getTime();

        // Monotonicity: a delayed reschedule must never change a cancelled appointment back to confirmed
        const nextStatus =
          appointment.status === "cancelled"
            ? "cancelled"
            : validDates && validOrder
              ? "confirmed"
              : "needs_review";

        await tx
          .update(appointmentsTable)
          .set({
            startTime: validDates ? parsedStart! : appointment.startTime,
            endTime: validDates && validOrder ? parsedEnd! : appointment.endTime,
            externalId: newUid || appointment.externalId,
            status: nextStatus,
          })
          .where(
            and(
              eq(appointmentsTable.id, appointment.id),
              eq(appointmentsTable.businessId, businessId),
            ),
          );

        reconcileResult = { accepted: true, duplicate: false, status: nextStatus };
      }
    } else {
      // Other events (e.g. BOOKING_CREATED) or events without targetExternalId: record provider event idempotency
      const accepted = await acceptProviderEvent(
        {
          businessId,
          provider: "Cal.com",
          externalEventId: rawExtEventId,
          eventType: triggerEvent,
          payload: body,
        },
        tx,
      );
      reconcileResult = { accepted: true, duplicate: !accepted, status: "accepted" };
    }
  });

  res.status(202).json({
    accepted: reconcileResult.accepted,
    duplicate: reconcileResult.duplicate,
    status: reconcileResult.status,
  });
});

export default router;