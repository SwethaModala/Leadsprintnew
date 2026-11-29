import crypto from "node:crypto";
import { Router, type IRouter } from "express";
import { and, count, desc, eq, gte, ilike, inArray, lte, or, sql } from "drizzle-orm";
import { db as defaultDb } from "@workspace/db";
import {
  activitiesTable,
  agentsTable,
  appointmentsTable,
  businessesTable,
  callsTable,
  contactsTable,
  leadsTable,
  membershipsTable,
  providerEventsTable,
  usageTable,
  usersTable,
  workflowJobsTable,
} from "@workspace/db";
import {
  ADMIN_ROLES,
  normalizeOrgRole,
  OPERATIONS_ROLES,
  READ_ROLES,
  requireRole,
} from "../middlewares/rbac";
import { listUserOrganizations } from "../lib/orgContext";
import { tenantEventBus } from "../lib/eventBus";
import {
  GetActiveCallsResponse,
  GetActivityQueryParams,
  GetActivityResponse,
  GetAppointmentsResponse,
  GetAuthMeResponse,
  GetAvailabilityBody,
  GetAvailabilityResponse,
  GetBusinessSettingsResponse,
  GetCallParams,
  GetCallResponse,
  GetCallsQueryParams,
  GetCallsResponse,
  GetLeadParams,
  GetLeadResponse,
  GetLeadsQueryParams,
  GetLeadsResponse,
  GetTodayResponse,
  GetUsageResponse,
  GetWeeklyReportResponse,
  ImportLeadsBody,
  ImportLeadsResponse,
  StartCallBody,
  StartCallResponse,
  StopCallBody,
  StopCallParams,
  SuppressLeadBody,
  SuppressLeadParams,
  SuppressLeadResponse,
  UpdateBusinessSettingsBody,
  UpdateBusinessSettingsResponse,
  UpdateLeadBody,
  UpdateLeadParams,
  UpdateLeadResponse,
  BookAppointmentBody,
  BookAppointmentResponse,
  SyncRetellCallsBody,
  SyncRetellCallsResponse,
  GetCallSyncStatusResponse,
} from "@workspace/api-zod";
import { syncRetellCallsForBusiness, getLatestCallSyncStatus } from "../lib/callSyncService";
import {
  hasRetellConfigForMarket,
  hasTwilioRoute,
  providerConfig,
  startRetellCall,
  stopRetellCall,
  getRetellCall,
  ProviderNotConfiguredError,
  type CalcomCredentialOverride,
  type RetellCredentialOverride,
} from "../lib/providers";
import { reconcileCallAndBillUnderLock } from "../lib/callBilling";
import { callMonitorManager } from "../lib/callMonitor";
import { loadTenantProviderSecrets } from "../lib/security";
import { EncryptionNotConfiguredError } from "../lib/crypto";
import { evaluateCallPolicy, validateQuietHours } from "../lib/policy";
import { getProfile, toApiProfile } from "../lib/verticals";
import { demoVerticalIsHomeServices, seedHomeServicesDemo } from "../lib/demoSeedHomeServices";
import { normalizePhone, samePhone, suppressContact } from "../lib/suppression";
import { timezoneForPhoneNumber, timezoneForUSPhoneNumber } from "../lib/areaCodeTimezones";
import {
  ConsentEvidenceError,
  describeConsent,
  normalizeConsentEvidence,
} from "../lib/consent";
import {
  buildOnboardingChecklist,
  liveCallingBlockedReason,
} from "../lib/onboarding";
import {
  dispatchQueuedCall,
  enqueueCallForLead,
  isRetryableBlock,
} from "../lib/callQueue";
import { getCurrentUsageRow, periodLabel, VOICE_COST_PER_MINUTE } from "../lib/usage";
import {
  AvailabilityError,
  BookingError,
  bookAppointmentForLead,
  getAvailabilityForBusiness,
  hasCalConfig,
} from "../lib/appointments";
import { logger } from "../lib/logger";

const router: IRouter = Router();

// Overridable database handle — see lib/callQueue.ts for why the
// acceptance tests run against a real embedded PostgreSQL rather than a
// mock.
let db: typeof defaultDb = defaultDb;

export function __setLeadsprintDb(next: typeof defaultDb): void {
  db = next;
}

export function __resetLeadsprintDb(): void {
  db = defaultDb;
}

const BUSINESS_ID = "business_demo";
const USER_ID = "user_demo";

// Exported so the demo-auth shortcut in routes/index.ts scopes requests to
// exactly the same seeded workspace the console falls back to.
export const DEMO_BUSINESS_ID = BUSINESS_ID;
export const DEMO_USER_ID = USER_ID;

/**
 * Demo seeding is now opt-in. Previously `ensureSeedData()` ran at import
 * time against ANY database — including production — writing a fake
 * "Northstar Realty" workspace with four fake leads and two fake calls.
 * A pilot customer must never see invented leads in their console, and a
 * production database must never contain a workspace nobody created.
 *
 * Requires an explicit flag AND a non-production NODE_ENV.
 */
export function demoSeedEnabled(): boolean {
  const requested = process.env["LEADSPRINT_DEMO_SEED"]?.trim().toLowerCase() === "true";
  return requested && process.env["NODE_ENV"] !== "production";
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

/**
 * A request with no resolved workspace is a bug or an auth failure — it is
 * never "the demo business". The old silent fallback to `business_demo`
 * meant a misconfigured production deployment served (and mutated) the
 * seeded demo workspace's leads, calls and appointments. Fail closed.
 */
export class WorkspaceScopeError extends Error {
  readonly statusCode = 401;
  constructor() {
    super(
      "No workspace is associated with this request. Sign in again; LeadSprint no longer falls back to the demo workspace.",
    );
  }
}

function scopedBusinessId(req: { leadSprintBusinessId?: string }): string {
  const businessId = req.leadSprintBusinessId;
  if (businessId) return businessId;
  if (demoSeedEnabled()) return BUSINESS_ID;
  throw new WorkspaceScopeError();
}

async function ensureSeedData(): Promise<void> {
  // `pnpm demo --vertical home_services` seeds the trades demo instead of the
  // real-estate one. Same gate as below: only runs where demo seeding does.
  if (demoVerticalIsHomeServices()) {
    await seedHomeServicesDemo(db, { businessId: BUSINESS_ID, userId: USER_ID });
    return;
  }
  let [business] = await db.select().from(businessesTable).where(eq(businessesTable.id, BUSINESS_ID));
  if (!business) {
    await db.insert(businessesTable).values({
      id: BUSINESS_ID,
      name: "Northstar Realty",
      market: "US",
      timezone: "America/New_York",
      phoneNumber: "+1 (212) 555-0148",
      transferNumber: "+1 (212) 555-0199",
      projectName: "Northstar Realty — Spring buyer campaign",
      servicesOrPropertyTypes: ["Condos", "Townhomes", "Single-family homes"],
      approvedFaq: "Northstar Realty helps buyers and renters find homes in Manhattan and Brooklyn. Share only configured project information, then offer a human handoff.",
      qualificationQuestions: ["What area are you looking in?", "What is your target budget?", "When are you hoping to move?", "Would you like to schedule a showing?"],
      escalationRules: "Do not answer legal, lending, appraisal, fair-housing, or availability questions outside approved information. Transfer or take a message.",
      calEventTypeId: "cal_demo_showing",
      retellAgentId: "retell_demo_agent",
    }).onConflictDoNothing();
  }

  let [user] = await db.select().from(usersTable).where(eq(usersTable.id, USER_ID));
  if (!user) {
    await db.insert(usersTable).values({ id: USER_ID, businessId: BUSINESS_ID, name: "Maya Patel", email: "maya@northstarrealty.example", role: "owner" }).onConflictDoNothing();
  }
  await db
    .insert(membershipsTable)
    .values({
      id: `mem_${USER_ID}_${BUSINESS_ID}`,
      userId: USER_ID,
      businessId: BUSINESS_ID,
      role: "owner",
    })
    .onConflictDoNothing();

  const existingLeads = await db.select({ id: leadsTable.id }).from(leadsTable).where(eq(leadsTable.businessId, BUSINESS_ID)).limit(1);
  if (existingLeads.length > 0) return;

  const seed = [
    { id: "contact_ava", name: "Ava Williams", phone: "+1 917 555 0184", email: "ava.williams@example.com", preferredLanguage: "en", propertyType: "Condo", budgetLabel: "$850k – $1.1M", location: "Williamsburg", timeline: "0–3 months", score: "hot", intentScore: 92, status: "new", nextAction: "Call within 15 minutes", source: "Zillow", campaign: "Spring buyer campaign" },
    { id: "contact_rohan", name: "Rohan Mehta", phone: "+1 646 555 0130", email: "rohan.mehta@example.com", preferredLanguage: "en", propertyType: "Townhome", budgetLabel: "$1.2M – $1.5M", location: "Park Slope", timeline: "3–6 months", score: "warm", intentScore: 74, status: "contacted", nextAction: "Confirm showing interest", source: "Website", campaign: "Spring buyer campaign" },
    { id: "contact_priya", name: "Priya Shah", phone: "+1 347 555 0162", email: "priya.shah@example.com", preferredLanguage: "en", propertyType: "Single-family home", budgetLabel: "Under $900k", location: "Queens", timeline: "6–12 months", score: "warm", intentScore: 61, status: "qualified", nextAction: "Send curated options", source: "Referral", campaign: "Spring buyer campaign" },
    { id: "contact_marcus", name: "Marcus Green", phone: "+1 718 555 0177", email: "marcus.green@example.com", preferredLanguage: "en", propertyType: "Condo", budgetLabel: "$650k – $800k", location: "Crown Heights", timeline: "Just browsing", score: "cold", intentScore: 38, status: "new", nextAction: "Follow up next week", source: "Instagram", campaign: "Spring buyer campaign" },
  ];

  for (const item of seed) {
    await db.insert(contactsTable).values({
      id: item.id,
      businessId: BUSINESS_ID,
      name: item.name,
      phone: item.phone,
      email: item.email,
      preferredLanguage: item.preferredLanguage,
      timezone: timezoneForUSPhoneNumber(item.phone),
      consentStatus: "valid",
      consentSource: `demo_seed:${item.source.toLowerCase()} enquiry form`,
      consentAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(leadsTable).values({
      id: id("lead"),
      businessId: BUSINESS_ID,
      contactId: item.id,
      source: item.source,
      campaign: item.campaign,
      project: "Northstar Realty",
      propertyType: item.propertyType,
      budgetLabel: item.budgetLabel,
      location: item.location,
      timeline: item.timeline,
      qualificationStatus: item.status === "qualified" ? "Qualified" : item.status === "contacted" ? "Contacted" : "New enquiry",
      intentScore: item.intentScore,
      score: item.score,
      status: item.status,
      nextAction: item.nextAction,
    }).onConflictDoNothing();
  }

  const seededLeads = await db.select().from(leadsTable).where(eq(leadsTable.businessId, BUSINESS_ID)).orderBy(leadsTable.createdAt);
  const now = new Date();
  const ava = seededLeads[0];
  const rohan = seededLeads[1];
  if (ava && rohan) {
    await db.insert(callsTable).values({
      id: "call_ava_latest",
      businessId: BUSINESS_ID,
      contactId: ava.contactId,
      leadId: ava.id,
      provider: "Retell",
      idempotencyKey: "seed_call_ava",
      status: "completed",
      startedAt: new Date(now.getTime() - 36 * 60 * 1000),
      endedAt: new Date(now.getTime() - 31 * 60 * 1000),
      durationSeconds: 296,
      summary: "Buyer is looking for a 2-bed condo in Williamsburg and is ready to view this weekend.",
      outcome: "Qualified — showing requested",
      transferred: true,
      booked: false,
    }).onConflictDoNothing();
    await db.insert(callsTable).values({
      id: "call_rohan_active",
      businessId: BUSINESS_ID,
      contactId: rohan.contactId,
      leadId: rohan.id,
      provider: "Retell",
      idempotencyKey: "seed_call_rohan",
      status: "in_progress",
      startedAt: new Date(now.getTime() - 2 * 60 * 1000),
      summary: "Live qualification call in progress.",
      outcome: "In progress",
    }).onConflictDoNothing();
    await db.insert(appointmentsTable).values({
      id: "appointment_priya",
      businessId: BUSINESS_ID,
      contactId: seededLeads[2]?.contactId ?? rohan.contactId,
      leadId: seededLeads[2]?.id ?? rohan.id,
      serviceOrProperty: "Northstar Realty buyer consultation",
      startTime: new Date(now.getTime() + 2 * 60 * 60 * 1000),
      endTime: new Date(now.getTime() + 2.5 * 60 * 60 * 1000),
      timezone: "America/New_York",
      externalId: "cal_booking_priya",
    }).onConflictDoNothing();
  }
  await db.insert(activitiesTable).values([
    { id: "activity_import", businessId: BUSINESS_ID, type: "import", title: "4 leads imported", detail: "Spring buyer campaign · Zillow + website", createdAt: new Date(now.getTime() - 45 * 60 * 1000) },
    { id: "activity_call", businessId: BUSINESS_ID, type: "call", title: "Ava Williams qualified", detail: "Showing interest captured by Retell", createdAt: new Date(now.getTime() - 32 * 60 * 1000) },
    { id: "activity_booking", businessId: BUSINESS_ID, type: "booking", title: "Buyer consultation booked", detail: "Today at 4:00 PM · Cal.com verified", createdAt: new Date(now.getTime() - 20 * 60 * 1000) },
  ]).onConflictDoNothing();
  await db.insert(usageTable).values({
    id: "usage_demo",
    businessId: BUSINESS_ID,
    periodStart: new Date(now.getFullYear(), now.getMonth(), 1),
    periodEnd: new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59),
    voiceMinutes: "18.4",
    smsCount: 0,
    bookingCount: 1,
    estimatedCost: "4.76",
  }).onConflictDoNothing();
}

// Fire-and-forget at boot so the demo workspace exists before the first
// request — but ONLY when demo seeding was explicitly requested on a
// non-production deployment (see demoSeedEnabled). A rejected promise
// here (database not reachable yet) must not become an unhandled
// rejection that takes the whole process down — the health endpoints and
// webhooks are supposed to stay up.
if (demoSeedEnabled()) {
  logger.warn(
    "LEADSPRINT_DEMO_SEED is enabled: writing the seeded demo workspace (fake leads, calls and appointments) into this database. Never enable this on a customer deployment.",
  );
  void ensureSeedData().catch((err) => {
    logger.error({ err }, "Demo seed data could not be created");
  });
}

async function getBusiness(businessId = BUSINESS_ID) {
  const [business] = await db.select().from(businessesTable).where(eq(businessesTable.id, businessId));
  return business;
}

async function getLeadDto(leadId: string, businessId = BUSINESS_ID) {
  const [row] = await db.select({ lead: leadsTable, contact: contactsTable }).from(leadsTable).innerJoin(contactsTable, eq(leadsTable.contactId, contactsTable.id)).where(and(eq(leadsTable.id, leadId), eq(leadsTable.businessId, businessId)));
  if (!row) return undefined;
  const [lastCall] = await db.select({ endedAt: callsTable.endedAt, startedAt: callsTable.startedAt }).from(callsTable).where(eq(callsTable.leadId, leadId)).orderBy(desc(callsTable.createdAt)).limit(1);
  return {
    id: row.lead.id, name: row.contact.name, phone: row.contact.phone, email: row.contact.email,
    preferred_language: row.contact.preferredLanguage, source: row.lead.source, campaign: row.lead.campaign,
    project: row.lead.project, property_type: row.lead.propertyType, budget_min: row.lead.budgetMin ? Number(row.lead.budgetMin) : null,
    budget_max: row.lead.budgetMax ? Number(row.lead.budgetMax) : null, budget_label: row.lead.budgetLabel,
    location: row.lead.location, timeline: row.lead.timeline, qualification_status: row.lead.qualificationStatus,
    intent_score: row.lead.intentScore, score: row.lead.score, next_action: row.lead.nextAction, status: row.lead.status,
    suppressed: Boolean(row.contact.suppressedAt), last_call: iso(lastCall?.endedAt ?? lastCall?.startedAt ?? null), created_at: row.lead.createdAt.toISOString(),
    // Consent state is operator-visible on every lead: a lead that cannot
    // lawfully be called must look different in the console, not just fail
    // silently at call time.
    consent_status: row.contact.consentStatus,
    consent_source: row.contact.consentSource ?? null,
    consent_at: iso(row.contact.consentAt ?? null),
    consent_detail: describeConsent({
      consentStatus: row.contact.consentStatus,
      consentSource: row.contact.consentSource,
      consentAt: row.contact.consentAt,
    }),
    callable: row.contact.consentStatus === "valid" && !row.contact.suppressedAt,
    // Industry-specific answers and the wording the person consented to.
    details: row.lead.details ?? {},
    urgency: row.lead.urgency ?? null,
    consent_evidence: row.contact.consentEvidence ?? null,
  };
}

async function getAppointmentDto(row: typeof appointmentsTable.$inferSelect, businessId = BUSINESS_ID) {
  const [lead] = await db.select({ lead: leadsTable, contact: contactsTable }).from(leadsTable).innerJoin(contactsTable, eq(leadsTable.contactId, contactsTable.id)).where(and(eq(leadsTable.id, row.leadId), eq(leadsTable.businessId, businessId)));
  return {
    id: row.id, lead_id: row.leadId, lead_name: lead?.contact.name ?? "Unknown lead",
    service_or_property: row.serviceOrProperty, start_time: row.startTime.toISOString(), end_time: row.endTime.toISOString(),
    timezone: row.timezone, calendar_provider: row.calendarProvider, external_id: row.externalId, status: row.status,
  };
}

async function getCallDto(row: typeof callsTable.$inferSelect) {
  const [contact] = await db.select().from(contactsTable).where(eq(contactsTable.id, row.contactId));
  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const analysis = (meta.call_analysis ?? {}) as Record<string, unknown>;

  const durationSec = row.durationSeconds;
  const costCents = typeof analysis.cost_cents === "number"
    ? analysis.cost_cents
    : typeof durationSec === "number" && durationSec > 0
      ? Math.round(Math.ceil(durationSec / 60) * VOICE_COST_PER_MINUTE * 100)
      : null;

  return {
    id: row.id,
    lead_id: row.leadId,
    lead_name: contact?.name ?? "Unknown lead",
    phone: contact?.phone ?? "",
    provider: row.provider,
    status: row.status as "queued" | "in_progress" | "completed" | "failed" | "uncertain" | "policy_blocked",
    direction: (row.direction as "inbound" | "outbound") || "outbound",
    started_at: iso(row.startedAt),
    ended_at: iso(row.endedAt),
    duration_seconds: row.durationSeconds,
    summary: row.summary,
    outcome: row.outcome,
    transferred: row.transferred,
    booked: row.booked,
    error_state: row.errorState,
    transcript: row.transcript ?? null,
    transcript_json: (row.transcriptJson ?? null) as Array<Record<string, unknown>> | null,
    recording_url: row.recordingUrl ? `/api/calls/${row.id}/recording` : null,
    has_recording: Boolean(row.recordingUrl),
    disconnection_reason: row.disconnectionReason ?? null,
    sentiment: typeof analysis.user_sentiment === "string" ? analysis.user_sentiment : null,
    call_successful: typeof analysis.call_successful === "boolean" ? analysis.call_successful : null,
    cost_cents: costCents,
    custom_analysis: (analysis.custom_analysis_data ?? null) as Record<string, unknown> | null,
  };
}

async function getActiveCallDto(row: typeof callsTable.$inferSelect) {
  let contactName: string | null = null;
  let phone = row.destinationNumber || row.callerNumber || "";
  if (row.contactId) {
    const [contact] = await db
      .select({ name: contactsTable.name, phone: contactsTable.phone })
      .from(contactsTable)
      .where(and(eq(contactsTable.id, row.contactId), eq(contactsTable.businessId, row.businessId)))
      .limit(1);
    if (contact) {
      contactName = contact.name && contact.name !== "Unknown caller" ? contact.name : null;
      if (!phone) phone = contact.phone;
    }
  }

  let agentName: string | null = null;
  if (row.agentId) {
    const [agent] = await db
      .select({ name: agentsTable.name })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, row.agentId), eq(agentsTable.businessId, row.businessId)))
      .limit(1);
    if (agent) agentName = agent.name;
  }

  const metadata = (row.metadata ?? {}) as Record<string, unknown>;

  return {
    id: row.id,
    lead_id: row.leadId && row.leadId !== "unknown" ? row.leadId : null,
    lead_name: contactName,
    phone,
    provider: row.provider,
    status: (row.status === "in_progress" || row.status === "uncertain" ? row.status : "queued") as "in_progress" | "queued" | "uncertain",
    direction: (row.direction === "inbound" ? "inbound" : "outbound") as "inbound" | "outbound",
    caller_number: row.callerNumber ?? null,
    destination_number: row.destinationNumber ?? null,
    agent_id: row.agentId ?? null,
    agent_name: agentName,
    started_at: iso(row.startedAt),
    duration_seconds: row.durationSeconds ?? null,
    created_at: row.createdAt.toISOString(),
    stop_pending: Boolean(metadata.operator_stop_pending),
    stop_ambiguous: Boolean(metadata.operator_stop_ambiguous),
    transfer_state: typeof metadata.transfer_state === "string" ? metadata.transfer_state : null,
    transfer_destination: typeof metadata.transfer_destination === "string" ? metadata.transfer_destination : null,
  };
}

router.get("/auth/me", requireRole(...READ_ROLES), async (_req, res): Promise<void> => {
  const req = _req;
  const businessId = scopedBusinessId(req);
  if (demoSeedEnabled() || businessId === BUSINESS_ID) {
    try {
      await ensureSeedData();
    } catch (err) {
      logger.error({ err }, "Failed to ensure seed data in /auth/me");
    }
  }
  let [user] = await db.select().from(usersTable).where(eq(usersTable.id, req.leadSprintUserId ?? USER_ID));
  let business = await getBusiness(businessId);
  if ((!user || !business) && businessId === BUSINESS_ID) {
    try {
      await ensureSeedData();
      [user] = await db.select().from(usersTable).where(eq(usersTable.id, req.leadSprintUserId ?? USER_ID));
      business = await getBusiness(businessId);
    } catch (err) {
      logger.error({ err }, "Retry ensure seed data in /auth/me failed");
    }
  }
  if (!user || !business) { res.status(503).json({ error: "Operator setup is not ready" }); return; }
  const activeRole = req.leadSprintRole ?? normalizeOrgRole(user.role);
  const organizations = await listUserOrganizations(db, user.id, business.id);
  res.json(GetAuthMeResponse.parse({
    user: { id: user.id, name: user.name, email: user.email, role: activeRole },
    business: { id: business.id, name: business.name, market: business.market, timezone: business.timezone, phone_number: business.phoneNumber, transfer_number: business.transferNumber, recording_disclosure: business.recordingDisclosure, ai_disclosure: business.aiDisclosure, quiet_hours: business.quietHours, max_call_attempts: business.maxCallAttempts, suppression_enabled: business.suppressionEnabled, vertical: getProfile(business.vertical).id },
    profile: toApiProfile(getProfile(business.vertical)),
    active_role: activeRole,
    organizations,
  }));
});

router.post("/auth/logout", async (_req, res): Promise<void> => { res.sendStatus(204); });

router.get("/leads", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const query = GetLeadsQueryParams.safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: query.error.message }); return; }
  const filters = [eq(leadsTable.businessId, BUSINESS_ID)];
  if (query.data.status) filters.push(eq(leadsTable.status, query.data.status));
  if (query.data.score) filters.push(eq(leadsTable.score, query.data.score));
  if (query.data.search) {
    filters.push(or(ilike(contactsTable.name, `%${query.data.search}%`), ilike(contactsTable.phone, `%${query.data.search}%`), ilike(leadsTable.location, `%${query.data.search}%`), sql`${leadsTable.details}::text ilike ${`%${query.data.search}%`}`)!);
  }
  const rows = await db.select({ id: leadsTable.id }).from(leadsTable).innerJoin(contactsTable, eq(leadsTable.contactId, contactsTable.id)).where(and(...filters)).orderBy(desc(leadsTable.createdAt));
  const result = await Promise.all(rows.map((row) => getLeadDto(row.id, BUSINESS_ID)));
  res.json(GetLeadsResponse.parse(result.filter(Boolean)));
});

router.get("/leads/:id", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const params = GetLeadParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const lead = await getLeadDto(params.data.id, BUSINESS_ID);
  if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }
  res.json(GetLeadResponse.parse(lead));
});

router.patch("/leads/:id", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const params = UpdateLeadParams.safeParse(req.params);
  const body = UpdateLeadBody.safeParse(req.body);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const [updated] = await db.update(leadsTable).set({
    status: body.data.status, nextAction: body.data.next_action, qualificationStatus: body.data.qualification_status,
    updatedAt: new Date(),
  }).where(and(eq(leadsTable.id, params.data.id), eq(leadsTable.businessId, BUSINESS_ID))).returning({ id: leadsTable.id });
  if (!updated) { res.status(404).json({ error: "Lead not found" }); return; }
  const lead = await getLeadDto(updated.id, BUSINESS_ID);
  res.json(UpdateLeadResponse.parse(lead));
});

router.post("/leads/:id/suppress", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const params = SuppressLeadParams.safeParse(req.params);
  const body = SuppressLeadBody.safeParse(req.body ?? {});
  if (!params.success || !body.success) { res.status(400).json({ error: "Invalid suppression request" }); return; }
  const [row] = await db.select({ contact: contactsTable }).from(leadsTable).innerJoin(contactsTable, eq(leadsTable.contactId, contactsTable.id)).where(and(eq(leadsTable.id, params.data.id), eq(leadsTable.businessId, BUSINESS_ID)));
  if (!row) { res.status(404).json({ error: "Lead not found" }); return; }
  // Previously wrote consent_status "suppressed", which is not a valid
  // ConsentStatus — every later read of this lead (and the whole leads list)
  // failed response validation with a 500. suppressContact revokes consent
  // instead and records the number on the do-not-call list.
  await suppressContact(db, { businessId: BUSINESS_ID, contactId: row.contact.id, phone: row.contact.phone, reason: body.data.reason ?? "Suppressed by operator", source: "operator" });
  const lead = await getLeadDto(params.data.id, BUSINESS_ID);
  res.json(SuppressLeadResponse.parse(lead));
});

router.post("/leads/import", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const body = ImportLeadsBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }

  // Launch gate: an import must say where consent for this batch came
  // from. Without it every imported contact lands as "unknown" and is
  // never callable — which is safe, but silently useless. Make the
  // operator state it up front instead.
  let batchConsent;
  try {
    batchConsent = normalizeConsentEvidence({
      status: body.data.consent_status ?? "unknown",
      source: body.data.consent_source,
      at: body.data.consent_at,
    });
  } catch (error) {
    if (error instanceof ConsentEvidenceError) { res.status(error.statusCode).json({ error: error.message }); return; }
    throw error;
  }

  const business = await getBusiness(BUSINESS_ID);
  const market = business?.market === "IN" ? "IN" : "US";
  const dndStatus = body.data.dnd_status ?? "unknown";
  const consentCategory = body.data.consent_category ?? "inquiry";

  let imported = 0;
  let skipped = 0;
  for (const row of body.data.rows) {
    const phone = normalizePhone(row.phone, market);
    const existing = await db.select({ id: contactsTable.id }).from(contactsTable).where(and(eq(contactsTable.businessId, BUSINESS_ID), samePhone(contactsTable.phone, row.phone, market))).limit(1);
    if (existing[0]) { skipped += 1; continue; }
    const contactId = id("contact");
    const leadId = id("lead");
    await db.insert(contactsTable).values({
      id: contactId,
      businessId: BUSINESS_ID,
      name: row.name,
      phone,
      email: row.email ?? null,
      timezone: timezoneForPhoneNumber(phone, market),
      consentStatus: batchConsent.consentStatus,
      consentSource: batchConsent.consentSource,
      consentAt: batchConsent.consentAt,
      dndStatus,
      consentCategory,
    });
    await db.insert(leadsTable).values({ id: leadId, businessId: BUSINESS_ID, contactId, source: row.source ?? "CSV import", campaign: row.campaign ?? "Pilot campaign", project: row.project ?? business?.projectName ?? "Configured project", propertyType: row.property_type ?? "Not specified", budgetLabel: row.budget_label ?? "Not specified", location: row.location ?? "Not specified", timeline: row.timeline ?? "Not specified", intentScore: 50, score: "warm", status: "new", nextAction: "Call lead" });
    imported += 1;
  }
  await db.insert(activitiesTable).values({ id: id("activity"), businessId: BUSINESS_ID, type: "import", title: `${imported} leads imported`, detail: `CSV import completed with duplicate checks · consent: ${describeConsent(batchConsent)}` });
  const leads = await db.select({ id: leadsTable.id }).from(leadsTable).where(eq(leadsTable.businessId, BUSINESS_ID)).orderBy(desc(leadsTable.createdAt));
  const result = await Promise.all(leads.slice(0, imported).map((lead) => getLeadDto(lead.id, BUSINESS_ID)));
  res.json(ImportLeadsResponse.parse({ imported, skipped, leads: result.filter(Boolean) }));
});

router.get("/calls/active", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const rows = await db
    .select()
    .from(callsTable)
    .where(
      and(
        eq(callsTable.businessId, BUSINESS_ID),
        or(
          eq(callsTable.status, "in_progress"),
          eq(callsTable.status, "queued"),
          eq(callsTable.status, "uncertain"),
        ),
      ),
    )
    .orderBy(desc(callsTable.createdAt));
  res.json(GetActiveCallsResponse.parse(await Promise.all(rows.map(getActiveCallDto))));
});

router.get("/calls", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const query = GetCallsQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const { status, direction, agent_id, search, from_date, to_date, page, limit } = query.data;

  const conditions = [eq(callsTable.businessId, BUSINESS_ID)];

  if (status) {
    conditions.push(eq(callsTable.status, status));
  }
  if (direction) {
    conditions.push(eq(callsTable.direction, direction));
  }
  if (agent_id) {
    conditions.push(eq(callsTable.agentId, agent_id));
  }
  if (from_date) {
    const fromTime = new Date(from_date);
    if (!Number.isNaN(fromTime.getTime())) {
      conditions.push(gte(callsTable.startedAt, fromTime));
    }
  }
  if (to_date) {
    const toTime = new Date(to_date);
    if (!Number.isNaN(toTime.getTime())) {
      conditions.push(lte(callsTable.startedAt, toTime));
    }
  }

  if (search && search.trim()) {
    const term = search.trim();
    const matchingContacts = await db
      .select({ id: contactsTable.id })
      .from(contactsTable)
      .where(
        and(
          eq(contactsTable.businessId, BUSINESS_ID),
          or(
            ilike(contactsTable.name, `%${term}%`),
            ilike(contactsTable.phone, `%${term}%`),
          ),
        ),
      );
    const matchingContactIds = matchingContacts.map((c) => c.id);

    const searchClauses = [
      ilike(callsTable.callerNumber, `%${term}%`),
      ilike(callsTable.destinationNumber, `%${term}%`),
      ilike(callsTable.summary, `%${term}%`),
      ilike(callsTable.outcome, `%${term}%`),
    ];
    if (matchingContactIds.length > 0) {
      searchClauses.push(inArray(callsTable.contactId, matchingContactIds));
    }
    conditions.push(or(...searchClauses)!);
  }

  const [countResult] = await db
    .select({ count: count() })
    .from(callsTable)
    .where(and(...conditions));
  const totalCount = Number(countResult?.count ?? 0);

  const pageNum = Math.max(1, Math.floor(Number(page) || 1));
  const limitNum = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  const offset = (pageNum - 1) * limitNum;
  const totalPages = Math.ceil(totalCount / limitNum) || 1;

  const rows = await db
    .select()
    .from(callsTable)
    .where(and(...conditions))
    .orderBy(desc(callsTable.startedAt), desc(callsTable.createdAt))
    .limit(limitNum)
    .offset(offset);

  res.setHeader("X-Total-Count", String(totalCount));
  res.setHeader("X-Page", String(pageNum));
  res.setHeader("X-Limit", String(limitNum));
  res.setHeader("X-Total-Pages", String(totalPages));

  res.json(GetCallsResponse.parse(await Promise.all(rows.map(getCallDto))));
});

router.post("/calls/sync", requireRole("admin", "owner"), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const body = SyncRetellCallsBody.safeParse(req.body ?? {});
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  try {
    const result = await syncRetellCallsForBusiness(BUSINESS_ID, {
      startDate: body.data.start_date,
      endDate: body.data.end_date,
      agentId: body.data.agent_id,
      limit: body.data.limit,
      maxCalls: body.data.max_calls,
    });
    res.json(SyncRetellCallsResponse.parse(result));
  } catch (err: unknown) {
    if ((err as any)?.statusCode === 409) {
      res.status(409).json({ error: (err as Error).message });
      return;
    }
    if ((err as any)?.statusCode === 400) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    if (err instanceof ProviderNotConfiguredError) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: (err as Error).message || "Failed to synchronise Retell calls" });
  }
});

router.get("/calls/sync/status", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const status = await getLatestCallSyncStatus(BUSINESS_ID);
  res.json(GetCallSyncStatusResponse.parse(status));
});

router.get("/calls/:id", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const params = GetCallParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const [row] = await db.select().from(callsTable).where(and(eq(callsTable.id, params.data.id), eq(callsTable.businessId, BUSINESS_ID)));
  if (!row) { res.status(404).json({ error: "Call not found" }); return; }
  res.json(GetCallResponse.parse(await getCallDto(row)));
});

router.get("/calls/:id/recording", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const callId = String(req.params.id);

  const [row] = await db
    .select({ id: callsTable.id, recordingUrl: callsTable.recordingUrl })
    .from(callsTable)
    .where(and(eq(callsTable.id, callId), eq(callsTable.businessId, BUSINESS_ID)))
    .limit(1);

  if (!row || !row.recordingUrl) {
    res.status(404).json({ error: "Recording not found" });
    return;
  }

  try {
    const rangeHeader = req.get("range");
    const upstreamRes = await fetch(row.recordingUrl, {
      headers: {
        ...(rangeHeader ? { range: rangeHeader } : {}),
      },
    });

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      res.status(502).json({ error: "Upstream audio recording unavailable" });
      return;
    }

    res.status(upstreamRes.status);
    const contentType = upstreamRes.headers.get("content-type") || "audio/mpeg";
    const contentLength = upstreamRes.headers.get("content-length");
    const contentRange = upstreamRes.headers.get("content-range");
    const acceptRanges = upstreamRes.headers.get("accept-ranges");

    res.setHeader("Content-Type", contentType);
    if (contentLength) res.setHeader("Content-Length", contentLength);
    if (contentRange) res.setHeader("Content-Range", contentRange);
    if (acceptRanges) res.setHeader("Accept-Ranges", acceptRanges);

    if (upstreamRes.body) {
      const { Readable } = await import("node:stream");
      Readable.fromWeb(upstreamRes.body as any).pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    logger.error({ err, callId }, "Error proxying call recording audio");
    res.status(502).json({ error: "Failed to stream audio recording" });
  }
});

router.post("/calls/start", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const body = StartCallBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const lead = await getLeadDto(body.data.lead_id, BUSINESS_ID);
  if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }

  // Already talking to this person — don't start a second call.
  const [existing] = await db.select().from(callsTable).where(and(eq(callsTable.leadId, body.data.lead_id), eq(callsTable.businessId, BUSINESS_ID), eq(callsTable.status, "in_progress"))).limit(1);
  if (existing) { res.json(StartCallResponse.parse(await getCallDto(existing))); return; }

  const business = await getBusiness(BUSINESS_ID);
  const market = business?.market === "IN" ? "IN" : "US";
  let retellCreds: RetellCredentialOverride | null = null;
  let calCreds: CalcomCredentialOverride | null = null;
  try {
    retellCreds = (await loadTenantProviderSecrets(db, BUSINESS_ID, "retell")) as RetellCredentialOverride | null;
    calCreds = (await loadTenantProviderSecrets(db, BUSINESS_ID, "calcom")) as CalcomCredentialOverride | null;
  } catch {
    // Ignore unreadable credentials in readiness gate; falls back to env.
  }

  // Setup gate: refuse to place live calls from a half-configured
  // workspace, before any row is written, so an unfinished onboarding is
  // an obvious error in the console rather than a mystery failure on a
  // real prospect's phone.
  const setupBlocked = liveCallingBlockedReason(business, {
    retellConfigured: hasRetellConfigForMarket(market, retellCreds),
    calcomConfigured: hasCalConfig(calCreds),
  });
  if (setupBlocked) {
    res.status(409).json({ error: setupBlocked, code: "SETUP_INCOMPLETE" });
    return;
  }

  // One shared implementation with the intake path and the cron worker
  // (lib/callQueue.ts): enqueue idempotently, then dispatch — with the
  // safety policy gate re-evaluated immediately before the provider
  // request.
  //
  // The idempotency key identifies "an operator's call attempt for this
  // lead", bucketed to the minute: two clicks (or a flaky-network retry)
  // inside the same minute collapse onto one call row, while a genuine
  // retry a minute later is a new attempt and really does re-dispatch.
  //
  // The key must not be permanent. It used to be `console_<leadId>` for
  // the life of the lead, so once the first attempt ended `policy_blocked`
  // — quiet hours, most commonly — every later click resolved to that same
  // blocked row, no dispatch ran, and the route still answered 201. The
  // operator was told a call had gone out when nothing had.
  const queued = await enqueueCallForLead({
    businessId: BUSINESS_ID,
    leadId: body.data.lead_id,
    idempotencyKey: `console_${body.data.lead_id}_${Math.floor(Date.now() / 60_000)}`,
    source: "console",
  });
  if (!queued) { res.status(404).json({ error: "Lead not found" }); return; }

  const dispatch = await dispatchQueuedCall({ businessId: BUSINESS_ID, callId: queued.call.id });
  const current = dispatch.call ?? queued.call;

  if (dispatch.outcome === "setup_incomplete") {
    res.status(409).json({ error: dispatch.message, code: "SETUP_INCOMPLETE" });
    return;
  }
  // Only a call the provider actually accepted is a success. Everything
  // else — blocked, uncertain, not configured — is reported as an error so
  // the console can never tell an operator a call went out when it did not.
  if (dispatch.outcome !== "started") {
    res.status(409).json({
      ...StartCallResponse.parse(await getCallDto(current)),
      outcome_detail: dispatch.outcome,
      error: dispatch.message ?? "The call could not be started.",
    });
    return;
  }
  tenantEventBus.broadcast(BUSINESS_ID, "call_update", {
    id: current.id,
    status: current.status,
    lead_id: current.leadId ?? null,
    direction: "outbound",
    duration_seconds: current.durationSeconds ?? null,
    outcome: current.outcome ?? null,
  });
  res.status(201).json(StartCallResponse.parse(await getCallDto(current)));
});

/**
 * POST /calls/:id/cancel — cancels a queued call before provider dispatch.
 */
router.post("/calls/:id/cancel", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const callId = typeof req.params.id === "string" ? req.params.id : "";

  const [cancelled] = await db
    .update(callsTable)
    .set({
      status: "failed",
      outcome: "Cancelled by operator",
      disconnectionReason: "canceled",
      endedAt: new Date(),
    })
    .where(
      and(
        eq(callsTable.id, callId),
        eq(callsTable.businessId, BUSINESS_ID),
        eq(callsTable.status, "queued"),
      ),
    )
    .returning();

  if (!cancelled) {
    const [current] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.id, callId), eq(callsTable.businessId, BUSINESS_ID)));
    if (!current) {
      res.status(404).json({ error: "Call not found" });
      return;
    }
    res.status(409).json({
      error: `Call cannot be cancelled because it is currently ${current.status}.`,
    });
    return;
  }

  // Also cancel any queued workflow job for this call
  await db
    .update(workflowJobsTable)
    .set({ status: "failed" })
    .where(
      and(
        eq(workflowJobsTable.businessId, BUSINESS_ID),
        eq(workflowJobsTable.idempotencyKey, cancelled.idempotencyKey),
        eq(workflowJobsTable.status, "queued"),
      ),
    );

  await db.insert(activitiesTable).values({
    id: id("activity"),
    businessId: BUSINESS_ID,
    type: "call",
    title: "Queued call cancelled",
    detail: `Call ${callId} was cancelled before provider dispatch.`,
  });

  res.json(await getCallDto(cancelled));
});

/**
 * Resolves the Retell API key for a tenant under strict fail-closed multi-tenant rules:
 * - If the tenant has saved credentials, use only that tenant's decrypted API key.
 * - If tenant credentials exist but the API key is missing or decryption fails, fail closed.
 * - Never fall back to the global Retell key when tenant credentials exist.
 * - Global platform fallback is only permitted for pilot/single-tenant workspaces without stored credentials,
 *   or when encryption is unconfigured.
 */
export async function resolveTenantRetellApiKey(
  database: typeof defaultDb,
  businessId: string,
): Promise<string | undefined> {
  try {
    const secrets = await loadTenantProviderSecrets(database, businessId, "retell");
    if (secrets !== null) {
      return (secrets as Record<string, string | undefined>).api_key ?? undefined;
    }
  } catch (err) {
    if (err instanceof EncryptionNotConfiguredError) {
      return providerConfig().retell.apiKey;
    }
    return undefined;
  }
  return providerConfig().retell.apiKey;
}

/**
 * GET /calls/:id/monitor-stream — streams live call transcript and tool events via SSE.
 */
router.get("/calls/:id/monitor-stream", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const callId = typeof req.params.id === "string" ? req.params.id : "";

  const [call] = await db
    .select()
    .from(callsTable)
    .where(and(eq(callsTable.id, callId), eq(callsTable.businessId, BUSINESS_ID)));

  if (!call) {
    res.status(404).json({ error: "Call not found" });
    return;
  }

  if (call.status !== "in_progress") {
    res.status(400).json({
      error: `Cannot monitor call with status '${call.status}'. Only in-progress calls can be monitored.`,
    });
    return;
  }

  if (!call.providerCallId) {
    res.status(400).json({ error: "Call has no active provider call ID" });
    return;
  }

  if (callMonitorManager.getTenantSessionCount(BUSINESS_ID) >= 10) {
    res.status(429).json({ error: "Too many concurrent monitoring sessions for this workspace" });
    return;
  }

  const apiKey = await resolveTenantRetellApiKey(db, BUSINESS_ID);

  if (!apiKey) {
    res.status(503).json({ error: "Retell API key is not configured for this workspace" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  try {
    const { cleanup } = callMonitorManager.subscribe({
      callId: call.id,
      businessId: BUSINESS_ID,
      providerCallId: call.providerCallId,
      apiKey,
      userId: req.leadSprintUserId || "anonymous",
      res,
    });

    req.on("close", cleanup);
  } catch (err: any) {
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || "Failed to establish monitor session" });
    }
  }
});

/**
 * POST /calls/:id/stop — stops an active call at provider or cancels a queued call.
 */
router.post("/calls/:id/stop", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const params = StopCallParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const callId = params.data.id;

  if (req.body === null || (req.body !== undefined && typeof req.body !== "object") || Array.isArray(req.body)) {
    res.status(400).json({ error: "Malformed request body: expected an object" });
    return;
  }
  const bodyParsed = StopCallBody.safeParse(req.body ?? {});
  if (!bodyParsed.success) {
    res.status(400).json({ error: bodyParsed.error.message });
    return;
  }
  const forceRetry = bodyParsed.data.force_retry === true;

  // Phase A: Short lock to validate state, cooldown, and claim durable stop attempt
  let claimResult: {
    kind: "terminal" | "cancel_queued" | "claim_granted";
    status?: string;
    call?: typeof callsTable.$inferSelect;
    attemptNumber?: number;
    providerCallId?: string;
  };

  try {
    claimResult = await db.transaction(async (tx) => {
      const [call] = await tx
        .select()
        .from(callsTable)
        .where(and(eq(callsTable.id, callId), eq(callsTable.businessId, BUSINESS_ID)))
        .for("update");

      if (!call) {
        throw new Error("NOT_FOUND");
      }

      if (call.status === "completed" || call.status === "failed") {
        return { kind: "terminal", status: call.status };
      }

      if (call.status === "queued") {
        // Cancel queued call directly
        const [cancelled] = await tx
          .update(callsTable)
          .set({
            status: "failed",
            outcome: "Cancelled by operator",
            disconnectionReason: "canceled",
            endedAt: new Date(),
          })
          .where(eq(callsTable.id, call.id))
          .returning();

        return { kind: "cancel_queued", call: cancelled };
      }

      if (!call.providerCallId) {
        throw new Error("NO_PROVIDER_CALL_ID");
      }

      // Check existing attempts for cooldown and pending lease
      const [latestAttempt] = await tx
        .select()
        .from(providerEventsTable)
        .where(
          and(
            eq(providerEventsTable.businessId, BUSINESS_ID),
            eq(providerEventsTable.provider, "Retell"),
            eq(providerEventsTable.eventType, "stop_call_attempt"),
            sql`${providerEventsTable.payload}->>'call_id' = ${callId}`,
          ),
        )
        .orderBy(desc(sql`(${providerEventsTable.payload}->>'attempt_number')::int`))
        .limit(1);

      if (latestAttempt) {
        const payload = latestAttempt.payload as Record<string, unknown>;
        const outcome = payload.outcome;
        const attemptedAt = new Date(payload.attempted_at as string).getTime();

        if (outcome === "pending" && Date.now() - attemptedAt < 10_000) {
          throw new Error("STOP_IN_FLIGHT");
        }

        if (forceRetry) {
          if (Date.now() - attemptedAt < 15_000) {
            throw new Error("COOLDOWN_NOT_ELAPSED");
          }
        } else if (
          outcome === "pending" ||
          outcome === "accepted" ||
          outcome === "ambiguous_5xx" ||
          outcome === "timeout"
        ) {
          throw new Error("FORCE_RETRY_REQUIRED");
        }
      }

      const nextAttemptNumber = latestAttempt
        ? Number((latestAttempt.payload as Record<string, unknown>).attempt_number) + 1
        : 1;

      const attemptedAtIso = new Date().toISOString();
      const rawExtEventId = `stop_attempt_${callId}_n${nextAttemptNumber}`;

      await tx.insert(providerEventsTable).values({
        id: `event_${crypto.randomUUID().slice(0, 12)}`,
        businessId: BUSINESS_ID,
        provider: "Retell",
        externalEventId: rawExtEventId,
        payloadHash: crypto.createHash("sha256").update(rawExtEventId).digest("hex"),
        eventType: "stop_call_attempt",
        payload: {
          call_id: callId,
          provider_call_id: call.providerCallId,
          attempt_number: nextAttemptNumber,
          attempted_at: attemptedAtIso,
          outcome: "pending",
          error_detail: null,
        },
        processedAt: new Date(),
      });

      return {
        kind: "claim_granted",
        call,
        attemptNumber: nextAttemptNumber,
        providerCallId: call.providerCallId,
      };
    });
  } catch (err: any) {
    if (err.message === "NOT_FOUND") {
      res.status(404).json({ error: "Call not found" });
      return;
    }
    if (err.message === "STOP_IN_FLIGHT") {
      res.status(409).json({ error: "A stop request is currently in flight for this call." });
      return;
    }
    if (err.message === "COOLDOWN_NOT_ELAPSED") {
      res.status(400).json({ error: "Must wait at least 15 seconds before force retry." });
      return;
    }
    if (err.message === "FORCE_RETRY_REQUIRED") {
      res.status(409).json({
        error: "Previous stop attempt was ambiguous. Requires force_retry after 15-second cooldown.",
      });
      return;
    }
    if (err.message === "NO_PROVIDER_CALL_ID") {
      res.status(400).json({ error: "Call does not have an active provider session." });
      return;
    }
    throw err;
  }

  if (claimResult.kind === "terminal") {
    res.json({
      call_id: callId,
      status: claimResult.status,
      message: "Call has already ended.",
      stop_pending: false,
      stop_ambiguous: false,
    });
    return;
  }

  if (claimResult.kind === "cancel_queued") {
    res.json({
      call_id: callId,
      status: "failed",
      message: "Queued call cancelled before provider dispatch.",
      stop_pending: false,
      stop_ambiguous: false,
    });
    return;
  }

  // Phase B: External HTTP Call (Zero Database Locks Held)
  const tenantRetell = (await loadTenantProviderSecrets(
    db,
    BUSINESS_ID,
    "retell",
  )) as RetellCredentialOverride | null;

  let httpStatus: number = 0;
  let errorDetail: string | null = null;
  let providerState: any = null;
  let finalOutcome: "provider_already_ended" | "provider_failed" | "accepted" | "ambiguous_5xx" | "rejected";

  if (forceRetry) {
    try {
      providerState = await getRetellCall(claimResult.providerCallId!, tenantRetell);
      const retellStatus = providerState?.call_status;
      if (retellStatus === "ended") {
        finalOutcome = "provider_already_ended";
      } else if (retellStatus === "not_connected" || retellStatus === "error") {
        finalOutcome = "provider_failed";
      } else if (retellStatus === "ongoing" || retellStatus === "registered") {
        try {
          const stopRes = await stopRetellCall(claimResult.providerCallId!, tenantRetell);
          httpStatus = stopRes.status;
          finalOutcome =
            httpStatus === 204 || httpStatus === 200
              ? "accepted"
              : httpStatus >= 500
                ? "ambiguous_5xx"
                : "rejected";
        } catch (stopErr: any) {
          httpStatus = stopErr.status ?? 500;
          errorDetail = stopErr.message ?? "Provider network failure on stop";
          finalOutcome = httpStatus >= 500 ? "ambiguous_5xx" : "rejected";
        }
      } else {
        // Unknown or unavailable provider state: preserve uncertain state and do not send stop
        finalOutcome = "ambiguous_5xx";
        errorDetail = `Unexpected provider call status: ${retellStatus}`;
      }
    } catch (getErr: any) {
      // Unreachable / network failure getting provider state: preserve uncertain state and do not send stop
      finalOutcome = "ambiguous_5xx";
      errorDetail = getErr.message ?? "Provider network failure on get-call";
    }
  } else {
    // Normal initial stop attempt
    try {
      const stopRes = await stopRetellCall(claimResult.providerCallId!, tenantRetell);
      httpStatus = stopRes.status;
      finalOutcome =
        httpStatus === 204 || httpStatus === 200
          ? "accepted"
          : httpStatus >= 500
            ? "ambiguous_5xx"
            : "rejected";
    } catch (err: any) {
      httpStatus = err.status ?? 500;
      errorDetail = err.message ?? "Provider network failure";
      finalOutcome = httpStatus >= 500 ? "ambiguous_5xx" : "rejected";
    }
  }

  // Phase C: Reacquire Lock & Resolve Outcome
  let finalStatus = "in_progress";

  await db.transaction(async (tx) => {
    const [call] = await tx
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.id, callId), eq(callsTable.businessId, BUSINESS_ID)))
      .for("update");

    // Persist attempt outcome
    await tx
      .update(providerEventsTable)
      .set({
        payload: sql`jsonb_set(
          jsonb_set(${providerEventsTable.payload}, '{outcome}', to_jsonb(${finalOutcome}::text)),
          '{completed_at}', to_jsonb(${new Date().toISOString()}::text)
        )`,
      })
      .where(
        and(
          eq(providerEventsTable.businessId, BUSINESS_ID),
          eq(providerEventsTable.provider, "Retell"),
          eq(providerEventsTable.eventType, "stop_call_attempt"),
          eq(
            providerEventsTable.externalEventId,
            `stop_attempt_${callId}_n${claimResult.attemptNumber}`,
          ),
        ),
      );

    if (!call) return;

    if (finalOutcome === "provider_already_ended") {
      const res = await reconcileCallAndBillUnderLock(tx, {
        callId: call.id,
        businessId: BUSINESS_ID,
        providerStatus: "ended",
        startTimestampMs: providerState?.start_timestamp,
        endTimestampMs: providerState?.end_timestamp,
        durationMs: providerState?.duration_ms,
        disconnectionReason: providerState?.disconnection_reason,
        transcript: providerState?.transcript,
        analysis: providerState?.call_analysis,
        sourceEvent: "stop:provider_already_ended",
      });
      finalStatus = res.status;
      return;
    }

    if (finalOutcome === "provider_failed") {
      const res = await reconcileCallAndBillUnderLock(tx, {
        callId: call.id,
        businessId: BUSINESS_ID,
        providerStatus: providerState?.call_status ?? "error",
        startTimestampMs: providerState?.start_timestamp,
        endTimestampMs: providerState?.end_timestamp,
        durationMs: providerState?.duration_ms,
        disconnectionReason: providerState?.disconnection_reason ?? "error",
        transcript: providerState?.transcript,
        analysis: providerState?.call_analysis,
        sourceEvent: "stop:provider_failed",
      });
      finalStatus = res.status;
      return;
    }

    if (call.status === "completed" || call.status === "failed") {
      finalStatus = call.status;
      return;
    }

    const currentMeta = (call.metadata ?? {}) as Record<string, unknown>;
    const isStopPending = finalOutcome === "accepted";
    const isStopAmbiguous = finalOutcome === "ambiguous_5xx";

    await tx
      .update(callsTable)
      .set({
        metadata: {
          ...currentMeta,
          operator_stop_pending: isStopPending,
          operator_stop_ambiguous: isStopAmbiguous,
        },
      })
      .where(eq(callsTable.id, call.id));

    finalStatus = call.status;
  });

  res.json({
    call_id: callId,
    status: finalStatus,
    message:
      finalOutcome === "provider_already_ended"
        ? "Provider confirmed call already ended."
        : finalOutcome === "provider_failed"
          ? "Provider confirmed call already failed/not connected."
          : finalOutcome === "accepted"
            ? "Stop command accepted by Retell. Call termination pending webhook."
            : finalOutcome === "ambiguous_5xx"
              ? "Stop command timed out or provider error. Call remains active/uncertain."
              : `Stop request rejected by Retell: ${errorDetail ?? "unknown"}`,
    stop_pending: finalOutcome === "accepted",
    stop_ambiguous: finalOutcome === "ambiguous_5xx",
  });
});

/**
 * POST /calls/:id/reconcile — force authoritative Retell state sync and billing evaluation.
 */
router.post("/calls/:id/reconcile", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const callId = typeof req.params.id === "string" ? req.params.id : "";

  // Phase A: Short lock to ensure call exists and is not already terminal
  const initial = await db.transaction(async (tx) => {
    const [call] = await tx
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.id, callId), eq(callsTable.businessId, BUSINESS_ID)))
      .for("update");
    if (!call) return null;
    return { providerCallId: call.providerCallId, status: call.status };
  });

  if (!initial) {
    res.status(404).json({ error: "Call not found" });
    return;
  }
  if (initial.status === "completed" || initial.status === "failed") {
    res.json({
      call_id: callId,
      status: initial.status,
      billed: false,
      message: "Call is already terminal.",
    });
    return;
  }
  if (!initial.providerCallId) {
    res.status(400).json({ error: "Call does not have an active provider session." });
    return;
  }

  // Phase B: Query Retell Get Call (Zero Database Locks Held)
  const tenantRetell = (await loadTenantProviderSecrets(
    db,
    BUSINESS_ID,
    "retell",
  )) as RetellCredentialOverride | null;

  let providerData: any;
  try {
    providerData = await getRetellCall(initial.providerCallId, tenantRetell);
  } catch (err: any) {
    res.status(502).json({ error: `Provider reconciliation failed: ${err.message}` });
    return;
  }

  // Phase C: Mandatory transaction boundary to reconcile state and claim billing
  const result = await db.transaction(async (tx) => {
    return await reconcileCallAndBillUnderLock(tx, {
      callId,
      businessId: BUSINESS_ID,
      providerStatus: providerData.call_status,
      startTimestampMs: providerData.start_timestamp,
      endTimestampMs: providerData.end_timestamp,
      durationMs: providerData.duration_ms,
      disconnectionReason: providerData.disconnection_reason,
      transcript: providerData.transcript ?? null,
      analysis: providerData.call_analysis ?? null,
      sourceEvent: "operator_reconciliation",
    });
  });

  res.json({
    call_id: callId,
    status: result.status,
    billed: result.billed,
    message: `Call reconciled to ${result.status}.`,
  });
});

/**
 * POST /calls/:id/retry — operator recovery for a call whose provider
 * state definitely failed, or which was delayed by quiet hours. An uncertain
 * provider submission must be reconciled with Retell before another attempt.
 * Re-queues under a stable key so repeated clicks cannot multiply calls. The
 * policy gate runs again on dispatch, so a retry can still be blocked.
 */
router.post("/calls/:id/retry", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const callId = typeof req.params.id === "string" ? req.params.id : "";
  const [row] = await db.select().from(callsTable).where(and(eq(callsTable.id, callId), eq(callsTable.businessId, BUSINESS_ID)));
  if (!row) { res.status(404).json({ error: "Call not found" }); return; }
  if (row.status === "uncertain") {
    res.status(409).json({
      error: "Retell may have accepted this call. Check the provider call log and reconcile its outcome before making another attempt.",
      code: "PROVIDER_RECONCILIATION_REQUIRED",
    });
    return;
  }
  if (!["failed", "policy_blocked"].includes(row.status)) {
    res.status(409).json({ error: `Only failed or quiet-hours-blocked calls can be retried; this one is ${row.status}.` });
    return;
  }
  // A blocked call is only worth retrying if the block can clear. Consent,
  // suppression, an unknown location, the attempt budget and the kill
  // switch are decisions — re-dispatching them places a call that must not
  // happen, or burns an attempt to prove the same answer.
  if (row.status === "policy_blocked" && !isRetryableBlock(row.errorState ?? undefined)) {
    res.status(409).json({
      error: `This call was blocked by ${row.errorState ?? "policy"} — that is a decision, not a delay. Resolve it (record consent, clear suppression, raise the attempt limit) before retrying.`,
      code: "POLICY_NOT_RETRYABLE",
    });
    return;
  }

  const queued = await enqueueCallForLead({
    businessId: BUSINESS_ID,
    leadId: row.leadId,
    idempotencyKey: `retry_${row.id}`,
    source: "console",
  });
  if (!queued) { res.status(404).json({ error: "Lead not found" }); return; }
  const dispatch = await dispatchQueuedCall({ businessId: BUSINESS_ID, callId: queued.call.id });
  const current = dispatch.call ?? queued.call;
  if (dispatch.outcome !== "started") {
    res.status(409).json({
      ...StartCallResponse.parse(await getCallDto(current)),
      outcome_detail: dispatch.outcome,
      error: dispatch.message ?? "The retry could not be started.",
    });
    return;
  }
  tenantEventBus.broadcast(BUSINESS_ID, "call_update", {
    id: current.id,
    status: current.status,
    lead_id: current.leadId ?? null,
    direction: "outbound",
    duration_seconds: current.durationSeconds ?? null,
    outcome: current.outcome ?? null,
  });
  res.status(201).json(StartCallResponse.parse(await getCallDto(current)));
});

router.get("/appointments", requireRole(...READ_ROLES), async (_req, res): Promise<void> => {
  const req = _req;
  const BUSINESS_ID = scopedBusinessId(req);
  const rows = await db.select().from(appointmentsTable).where(and(eq(appointmentsTable.businessId, BUSINESS_ID), eq(appointmentsTable.status, "confirmed"))).orderBy(appointmentsTable.startTime);
  res.json(GetAppointmentsResponse.parse(await Promise.all(rows.map((row) => getAppointmentDto(row, BUSINESS_ID)))));
});

router.post("/appointments/availability", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const body = GetAvailabilityBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  try {
    const slots = await getAvailabilityForBusiness(BUSINESS_ID, body.data.date.toISOString().slice(0, 10));
    res.json(GetAvailabilityResponse.parse(slots));
  } catch (error) {
    if (error instanceof AvailabilityError) {
      req.log.error({ err: error.message }, "Cal.com availability failed");
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    throw error;
  }
});

router.post("/appointments/book", requireRole(...OPERATIONS_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const body = BookAppointmentBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  try {
    const created = await bookAppointmentForLead({
      businessId: BUSINESS_ID,
      leadId: body.data.lead_id,
      slotStart: new Date(body.data.slot_start),
      slotEnd: new Date(body.data.slot_end),
      source: "console",
    });
    res.status(201).json(BookAppointmentResponse.parse(await getAppointmentDto(created, BUSINESS_ID)));
  } catch (error) {
    if (error instanceof BookingError) {
      req.log.error({ err: error.message, leadId: body.data.lead_id }, "Cal.com booking failed");
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    throw error;
  }
});

async function resolveConnectedServices(
  businessId: string,
  business: typeof businessesTable.$inferSelect | undefined,
): Promise<{
  retellAgentId: string | null;
  calEventTypeId: string | null;
  retellConfigured: boolean;
  calcomConfigured: boolean;
}> {
  const market = business?.market === "IN" ? "IN" : "US";
  let retellCreds: RetellCredentialOverride | null = null;
  let calCreds: CalcomCredentialOverride | null = null;
  try {
    retellCreds = (await loadTenantProviderSecrets(db, businessId, "retell")) as RetellCredentialOverride | null;
  } catch { }
  try {
    calCreds = (await loadTenantProviderSecrets(db, businessId, "calcom")) as CalcomCredentialOverride | null;
  } catch { }

  // 1. Resolve active linked agent from agents table, falling back to business.retellAgentId
  let activeRetellAgentId: string | null = null;
  const [activeAgent] = await db
    .select({ retellAgentId: agentsTable.retellAgentId })
    .from(agentsTable)
    .where(and(eq(agentsTable.businessId, businessId), eq(agentsTable.status, "active")))
    .orderBy(desc(agentsTable.updatedAt))
    .limit(1);

  if (activeAgent?.retellAgentId) {
    activeRetellAgentId = activeAgent.retellAgentId;
  } else if (business?.retellAgentId) {
    activeRetellAgentId = business.retellAgentId;
  }

  // 2. Resolve Cal.com event type ID strictly per tenant credentials or fallback
  let effectiveCalEventTypeId: string | null = null;
  if (calCreds) {
    // If tenant configured their own Cal.com credentials, must have both api_key and event_type_id
    const apiKey = calCreds.api_key;
    const eventTypeId = calCreds.event_type_id;
    if (apiKey && eventTypeId) {
      effectiveCalEventTypeId = eventTypeId;
    }
  } else {
    // If no tenant credential record exists:
    // First preserve valid business.calEventTypeId if present
    if (business?.calEventTypeId) {
      effectiveCalEventTypeId = business.calEventTypeId;
    } else {
      // Otherwise fall back to global env if global CALCOM_API_KEY is configured
      const globalCfg = providerConfig().calcom;
      if (globalCfg.apiKey) {
        effectiveCalEventTypeId = globalCfg.eventTypeId || null;
      }
    }
  }

  const retellConfigured = hasRetellConfigForMarket(market, retellCreds);
  const calcomConfigured = hasCalConfig(calCreds);

  return {
    retellAgentId: activeRetellAgentId,
    calEventTypeId: effectiveCalEventTypeId,
    retellConfigured,
    calcomConfigured,
  };
}

/**
 * Pilot setup checklist. The console shows this on the Today screen and a
 * dedicated setup panel; `ready_for_live_calls: false` means POST
 * /calls/start and the automatic intake path both refuse to dial.
 */
router.get("/onboarding/checklist", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const business = await getBusiness(BUSINESS_ID);
  const connected = await resolveConnectedServices(BUSINESS_ID, business);
  res.json(buildOnboardingChecklist(business, {
    retellConfigured: connected.retellConfigured,
    calcomConfigured: connected.calcomConfigured,
    effectiveRetellAgentId: connected.retellAgentId,
    effectiveCalEventTypeId: connected.calEventTypeId,
  }));
});

router.get("/business-settings", requireRole(...READ_ROLES), async (_req, res): Promise<void> => {
  const req = _req;
  const BUSINESS_ID = scopedBusinessId(req);
  const business = await getBusiness(BUSINESS_ID);
  if (!business) { res.status(503).json({ error: "Business setup is not ready" }); return; }
  const connected = await resolveConnectedServices(BUSINESS_ID, business);
  res.json(GetBusinessSettingsResponse.parse({
    id: business.id, name: business.name, market: business.market, timezone: business.timezone, phone_number: business.phoneNumber, transfer_number: business.transferNumber,
    recording_disclosure: business.recordingDisclosure, ai_disclosure: business.aiDisclosure, quiet_hours: business.quietHours, max_call_attempts: business.maxCallAttempts, suppression_enabled: business.suppressionEnabled,
    project_name: business.projectName, services_or_property_types: business.servicesOrPropertyTypes, approved_faq: business.approvedFaq, qualification_questions: business.qualificationQuestions, escalation_rules: business.escalationRules,
    cal_event_type_id: connected.calEventTypeId, retell_agent_id: connected.retellAgentId,
    vertical: getProfile(business.vertical).id, notify_email: business.notifyEmail, service_area_zips: business.serviceAreaZips, pricing_policy: business.pricingPolicy,
  }));
});

router.patch("/business-settings", requireRole(...ADMIN_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const body = UpdateBusinessSettingsBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  // A quiet-hours value the gate can't parse used to be saved and then
  // silently ignored, so "9pm-8am" meant "call at any hour". Reject it here.
  if (body.data.quiet_hours !== undefined) {
    const problem = validateQuietHours(body.data.quiet_hours);
    if (problem) { res.status(400).json({ error: problem }); return; }
  }
  // An email the alert sender cannot deliver to is worse than none: reject it
  // here. An empty string means "clear it", same as null.
  let notifyEmail: string | null | undefined;
  if (body.data.notify_email !== undefined) {
    const trimmed = body.data.notify_email === null ? "" : body.data.notify_email.trim();
    if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      res.status(400).json({ error: "notify_email must be a valid email address." });
      return;
    }
    notifyEmail = trimmed || null;
  }
  const [updated] = await db.update(businessesTable).set({
    market: body.data.market, timezone: body.data.timezone, transferNumber: body.data.transfer_number, projectName: body.data.project_name,
    approvedFaq: body.data.approved_faq, qualificationQuestions: body.data.qualification_questions, recordingDisclosure: body.data.recording_disclosure,
    aiDisclosure: body.data.ai_disclosure, quietHours: body.data.quiet_hours, maxCallAttempts: body.data.max_call_attempts,
    vertical: body.data.vertical, notifyEmail, serviceAreaZips: body.data.service_area_zips, pricingPolicy: body.data.pricing_policy, updatedAt: new Date(),
  }).where(eq(businessesTable.id, BUSINESS_ID)).returning();
  if (!updated) { res.status(404).json({ error: "Business not found" }); return; }
  const connected = await resolveConnectedServices(BUSINESS_ID, updated);
  res.json(UpdateBusinessSettingsResponse.parse({
    id: updated.id, name: updated.name, market: updated.market, timezone: updated.timezone, phone_number: updated.phoneNumber, transfer_number: updated.transferNumber,
    recording_disclosure: updated.recordingDisclosure, ai_disclosure: updated.aiDisclosure, quiet_hours: updated.quietHours, max_call_attempts: updated.maxCallAttempts, suppression_enabled: updated.suppressionEnabled,
    project_name: updated.projectName, services_or_property_types: updated.servicesOrPropertyTypes, approved_faq: updated.approvedFaq, qualification_questions: updated.qualificationQuestions, escalation_rules: updated.escalationRules,
    cal_event_type_id: connected.calEventTypeId, retell_agent_id: connected.retellAgentId,
    vertical: getProfile(updated.vertical).id, notify_email: updated.notifyEmail, service_area_zips: updated.serviceAreaZips, pricing_policy: updated.pricingPolicy,
  }));
});

router.get("/activity", requireRole(...READ_ROLES), async (req, res): Promise<void> => {
  const BUSINESS_ID = scopedBusinessId(req);
  const query = GetActivityQueryParams.safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: query.error.message }); return; }
  const rows = await db.select().from(activitiesTable).where(eq(activitiesTable.businessId, BUSINESS_ID)).orderBy(desc(activitiesTable.createdAt)).limit(query.data.limit ?? 8);
  res.json(GetActivityResponse.parse(rows.map((row) => ({ id: row.id, type: row.type, title: row.title, detail: row.detail, created_at: row.createdAt.toISOString() }))));
});

router.get("/today", requireRole(...READ_ROLES), async (_req, res): Promise<void> => {
  const req = _req;
  const BUSINESS_ID = scopedBusinessId(req);
  const [business] = await db.select().from(businessesTable).where(eq(businessesTable.id, BUSINESS_ID));

  const [leadMetrics] = await db
    .select({
      newLeads: sql<number>`count(*) filter (where ${leadsTable.status} = 'new')::int`,
      hotLeads: sql<number>`count(*) filter (where ${leadsTable.score} = 'hot')::int`,
    })
    .from(leadsTable)
    .where(eq(leadsTable.businessId, BUSINESS_ID));

  const [callMetrics] = await db
    .select({
      callsInProgress: sql<number>`count(*) filter (where ${callsTable.status} = 'in_progress')::int`,
      failedCalls: sql<number>`count(*) filter (where ${callsTable.status} in ('failed', 'uncertain'))::int`,
    })
    .from(callsTable)
    .where(eq(callsTable.businessId, BUSINESS_ID));

  // "Today" means the business's own calendar day, not the last 24 hours
  // and not all of history: the metric below counts only appointments
  // starting inside it, so a booking for next month cannot show up as a
  // booking today.
  const dayLabel = new Intl.DateTimeFormat("en-CA", {
    timeZone: business?.timezone ?? "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const [todayAppointments, appointments] = await Promise.all([
    db
      .select({ id: appointmentsTable.id })
      .from(appointmentsTable)
      .where(
        and(
          eq(appointmentsTable.businessId, BUSINESS_ID),
          eq(appointmentsTable.status, "confirmed"),
          sql`to_char(${appointmentsTable.startTime} AT TIME ZONE ${business?.timezone ?? "UTC"}, 'YYYY-MM-DD') = ${dayLabel}`,
        ),
      ),
    db
      .select()
      .from(appointmentsTable)
      .where(and(eq(appointmentsTable.businessId, BUSINESS_ID), eq(appointmentsTable.status, "confirmed")))
      .orderBy(appointmentsTable.startTime),
  ]);

  const activities = await db
    .select()
    .from(activitiesTable)
    .where(eq(activitiesTable.businessId, BUSINESS_ID))
    .orderBy(desc(activitiesTable.createdAt))
    .limit(8);

  const upcoming = await Promise.all(appointments.map((row) => getAppointmentDto(row, BUSINESS_ID)));

  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [recentMessages] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(activitiesTable)
    .where(
      and(
        eq(activitiesTable.businessId, BUSINESS_ID),
        eq(activitiesTable.type, "message"),
        gte(activitiesTable.createdAt, weekAgo),
      ),
    );

  const warnings = [
    ...(hasRetellConfigForMarket() ? [] : ["Retell live calling is not configured; calls stay in safe demo mode"]),
    ...(hasCalConfig() ? [] : ["Cal.com live booking is not configured; availability stays simulated"]),
    ...(business?.market === "IN" && !hasTwilioRoute("IN") ? ["India telephony route is not configured"] : []),
    ...(business?.market !== "IN" && !hasTwilioRoute("US") ? ["US telephony route is not configured"] : []),
  ];

  res.json(GetTodayResponse.parse({
    date_label: new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: business?.timezone ?? "UTC" }).format(new Date()),
    metrics: {
      new_leads: leadMetrics?.newLeads ?? 0,
      calls_in_progress: callMetrics?.callsInProgress ?? 0,
      hot_leads: leadMetrics?.hotLeads ?? 0,
      appointments_today: todayAppointments.length,
      failed_calls: callMetrics?.failedCalls ?? 0,
      unresolved_messages: recentMessages?.count ?? 0,
    },
    setup_warnings: warnings,
    upcoming,
    recent_activity: activities.map((row) => ({ id: row.id, type: row.type, title: row.title, detail: row.detail, created_at: row.createdAt.toISOString() })),
  }));
});

router.get("/reports/weekly", requireRole(...READ_ROLES), async (_req, res): Promise<void> => {
  const req = _req;
  const BUSINESS_ID = scopedBusinessId(req);
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [business] = await db.select().from(businessesTable).where(eq(businessesTable.id, BUSINESS_ID));

  const [callStats] = await db
    .select({
      callsAttempted: sql<number>`count(*)::int`,
      callsConnected: sql<number>`count(*) filter (where ${callsTable.status} in ('completed', 'in_progress'))::int`,
      transferredCount: sql<number>`count(*) filter (where ${callsTable.transferred} = true)::int`,
      failedActions: sql<number>`count(*) filter (where ${callsTable.status} in ('failed', 'uncertain'))::int`,
      totalDurationSeconds: sql<number>`coalesce(sum(${callsTable.durationSeconds}), 0)::int`,
    })
    .from(callsTable)
    .where(and(eq(callsTable.businessId, BUSINESS_ID), gte(callsTable.createdAt, weekAgo)));

  const [leadStats] = await db
    .select({
      leadsReceived: sql<number>`count(*)::int`,
      qualifiedLeads: sql<number>`count(*) filter (where ${leadsTable.status} in ('qualified', 'booked'))::int`,
    })
    .from(leadsTable)
    .where(and(eq(leadsTable.businessId, BUSINESS_ID), gte(leadsTable.createdAt, weekAgo)));

  const [apptStats] = await db
    .select({
      appointmentsBooked: sql<number>`count(*)::int`,
    })
    .from(appointmentsTable)
    .where(and(eq(appointmentsTable.businessId, BUSINESS_ID), gte(appointmentsTable.startTime, weekAgo)));

  const callsAttempted = callStats?.callsAttempted ?? 0;
  const transferredCount = callStats?.transferredCount ?? 0;
  const durationSeconds = callStats?.totalDurationSeconds ?? 0;
  const voiceMinutes = Number((durationSeconds / 60).toFixed(2));
  const transferRate = callsAttempted > 0 ? transferredCount / callsAttempted : 0;

  const windowFmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: business?.timezone ?? "UTC" });

  res.json(GetWeeklyReportResponse.parse({
    period_label: `${windowFmt.format(weekAgo)} – ${windowFmt.format(new Date())} · pilot report`,
    leads_received: leadStats?.leadsReceived ?? 0,
    calls_attempted: callsAttempted,
    calls_connected: callStats?.callsConnected ?? 0,
    qualified_leads: leadStats?.qualifiedLeads ?? 0,
    appointments_booked: apptStats?.appointmentsBooked ?? 0,
    transfer_rate: transferRate,
    failed_actions: callStats?.failedActions ?? 0,
    voice_minutes: voiceMinutes,
    estimated_provider_cost: Number((voiceMinutes * VOICE_COST_PER_MINUTE).toFixed(2)),
  }));
});

router.get("/usage", requireRole(...READ_ROLES), async (_req, res): Promise<void> => {
  const req = _req;
  const BUSINESS_ID = scopedBusinessId(req);
  // Monthly period row, created at zero on first use — the label comes
  // from the row's own periodStart, so it can never drift from the
  // numbers the way the old hard-coded "September 2026" did.
  const usage = await getCurrentUsageRow(db, BUSINESS_ID);
  res.json(GetUsageResponse.parse({ period_label: periodLabel(usage.periodStart), voice_minutes: Number(usage?.voiceMinutes ?? 0), included_minutes: 300, sms_count: usage?.smsCount ?? 0, booking_count: usage?.bookingCount ?? 0, estimated_cost: Number(usage?.estimatedCost ?? 0) }));
});

export default router;
