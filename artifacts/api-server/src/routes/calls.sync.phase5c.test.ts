import crypto from "node:crypto";
import express, { type Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentsTable,
  businessesTable,
  callSyncsTable,
  callsTable,
  contactsTable,
  leadsTable,
  phoneNumbersTable,
  usageTable,
} from "@workspace/db/schema";
import { createTestDb, pilotBusiness, type TestDb } from "../test/testDb";
import leadsprintRouter, { __resetLeadsprintDb, __setLeadsprintDb } from "./leadsprint";
import { __resetCallSyncDb, __setCallSyncDb } from "../lib/callSyncService";
import { __resetAgentsDb, __setAgentsDb } from "./agents";
import { tenantEventBus } from "../lib/eventBus";
import { callMonitorManager } from "../lib/callMonitor";

const RETELL_KEY = "test_retell_phase5c_key";
const BIZ_A = "biz_phase5c_alpha";
const BIZ_B = "biz_phase5c_beta";
const AGENT_A = "agent_alpha_retell";
const AGENT_B = "agent_beta_retell";
const PHONE_A = "+14155550111";

let db: TestDb;
let app: Express;

function buildApp(): Express {
  const expressApp = express();
  expressApp.use(express.json());
  expressApp.use((req, _res, next) => {
    const userId = req.get("x-test-user-id") ?? "usr_test";
    const businessId = req.get("x-test-business-id") ?? BIZ_A;
    const role = req.get("x-test-role") ?? "owner";
    req.leadSprintUserId = userId;
    req.leadSprintBusinessId = businessId;
    req.leadSprintRole = role as never;
    next();
  });
  expressApp.use("/api", leadsprintRouter);
  return expressApp;
}

describe("LeadSprint Phase 5C — Retell Historical Call Backfill & Automatic Synchronisation", () => {
  beforeEach(async () => {
    process.env.NODE_ENV = "test";
    process.env.RETELL_API_KEY = RETELL_KEY;

    db = await createTestDb();
    __setLeadsprintDb(db as any);
    __setCallSyncDb(db as any);
    __setAgentsDb(db as any);
    tenantEventBus.reset();
    callMonitorManager.reset();
    app = buildApp();

    // Seed businesses
    await db.insert(businessesTable).values([
      pilotBusiness({
        id: BIZ_A,
        name: "Alpha Realty",
        market: "US",
        phoneNumber: PHONE_A,
      }),
      pilotBusiness({
        id: BIZ_B,
        name: "Beta Realty",
        market: "US",
        phoneNumber: "+13125550222",
      }),
    ]);

    // Seed agents
    await db.insert(agentsTable).values([
      {
        id: "ag_internal_a",
        businessId: BIZ_A,
        name: "Alpha Voice Agent",
        retellAgentId: AGENT_A,
        status: "active",
      },
      {
        id: "ag_internal_b",
        businessId: BIZ_B,
        name: "Beta Voice Agent",
        retellAgentId: AGENT_B,
        status: "active",
      },
    ]);

    // Seed phone number
    await db.insert(phoneNumbersTable).values({
      id: "pn_alpha_1",
      businessId: BIZ_A,
      e164Number: PHONE_A,
      inboundAgentId: "ag_internal_a",
      outboundAgentId: "ag_internal_a",
      status: "active",
    });

    vi.restoreAllMocks();
  });

  afterEach(() => {
    __resetLeadsprintDb();
    __resetCallSyncDb();
    __resetAgentsDb();
    vi.restoreAllMocks();
  });

  it("1. Historical Call Backfill: imports calls, transcripts, recordings, and analysis, creating contacts and leads", async () => {
    const mockRetellCalls = [
      {
        call_id: "retell_hist_1",
        call_type: "inbound_phone_call",
        agent_id: AGENT_A,
        to_number: PHONE_A,
        from_number: "+14155559876",
        direction: "inbound",
        start_timestamp: 1720000000000,
        end_timestamp: 1720000060000,
        duration_ms: 60000,
        disconnection_reason: "user_hangup",
        recording_url: "https://api.retellai.com/recordings/hist_1.wav",
        transcript: "Agent: Hello! Customer: I'm interested in buying a home.",
        transcript_object: [
          { role: "agent", content: "Hello!" },
          { role: "user", content: "I'm interested in buying a home." },
        ],
        call_analysis: {
          call_summary: "Customer interested in buying a home in downtown.",
          user_sentiment: "Positive",
          call_successful: true,
          call_outcome: "Qualified lead",
          custom_analysis_data: { budget: "$800k" },
          cost_cents: 25,
        },
        metadata: {
          business_id: BIZ_A,
          customer_name: "Jane Doe",
        },
      },
    ];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes("/v2/list-calls")) {
        return new Response(JSON.stringify({ calls: mockRetellCalls }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const syncRes = await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({});

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.status).toBe("completed");
    expect(syncRes.body.imported).toBe(1);
    expect(syncRes.body.updated).toBe(0);
    expect(syncRes.body.skipped).toBe(0);

    // Verify contact was created
    const [contact] = await db
      .select()
      .from(contactsTable)
      .where(and(eq(contactsTable.businessId, BIZ_A), eq(contactsTable.phone, "+14155559876")));
    expect(contact).toBeDefined();
    expect(contact.name).toBe("Jane Doe");

    // Verify lead was created
    const [lead] = await db
      .select()
      .from(leadsTable)
      .where(and(eq(leadsTable.businessId, BIZ_A), eq(leadsTable.contactId, contact.id)));
    expect(lead).toBeDefined();
    expect(lead.source).toBe("Retell Inbound");

    // Verify call was created with full metadata and analysis
    const [call] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_A), eq(callsTable.providerCallId, "retell_hist_1")));
    expect(call).toBeDefined();
    expect(call.status).toBe("completed");
    expect(call.direction).toBe("inbound");
    expect(call.durationSeconds).toBe(60);
    expect(call.disconnectionReason).toBe("user_hangup");
    expect(call.recordingUrl).toBe("https://api.retellai.com/recordings/hist_1.wav");
    expect(call.summary).toBe("Customer interested in buying a home in downtown.");
    expect(call.outcome).toBe("Qualified lead");
    expect(call.transcript).toContain("I'm interested in buying a home.");
    expect(call.transcriptJson).toHaveLength(2);

    const meta = call.metadata as any;
    expect(meta.call_analysis.user_sentiment).toBe("Positive");
    expect(meta.call_analysis.call_successful).toBe(true);
    expect(meta.call_analysis.cost_cents).toBe(25);
  });

  it("2. Pagination: fetches multiple pages of historical calls using pagination_key", async () => {
    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes("/v2/list-calls")) {
        callCount++;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              calls: [
                {
                  call_id: "retell_page_1",
                  agent_id: AGENT_A,
                  to_number: "+14155551111",
                  direction: "outbound",
                  duration_ms: 30000,
                  disconnection_reason: "user_hangup",
                  metadata: { business_id: BIZ_A },
                },
              ],
              pagination_key: "page_2_cursor",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        } else {
          return new Response(
            JSON.stringify({
              calls: [
                {
                  call_id: "retell_page_2",
                  agent_id: AGENT_A,
                  to_number: "+14155552222",
                  direction: "outbound",
                  duration_ms: 45000,
                  disconnection_reason: "agent_hangup",
                  metadata: { business_id: BIZ_A },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const syncRes = await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({ limit: 1 });

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.imported).toBe(2);
    expect(syncRes.body.total_fetched).toBe(2);
    expect(callCount).toBe(2);

    const calls = await db.select().from(callsTable).where(eq(callsTable.businessId, BIZ_A));
    expect(calls).toHaveLength(2);
  });

  it("3. Duplicate Prevention & Monotonic Updates: reconciles existing calls without duplicating or erasing data", async () => {
    // Insert an existing call with partial state
    const contactId = "contact_existing_1";
    const leadId = "lead_existing_1";
    await db.insert(contactsTable).values({
      id: contactId,
      businessId: BIZ_A,
      name: "Existing Contact",
      phone: "+14155553333",
    });
    await db.insert(leadsTable).values({
      id: leadId,
      businessId: BIZ_A,
      contactId,
      project: "Condo",
      propertyType: "Condo",
      budgetLabel: "$500k",
      location: "NY",
      timeline: "Now",
    });
    await db.insert(callsTable).values({
      id: "call_existing_row",
      businessId: BIZ_A,
      contactId,
      leadId,
      provider: "Retell",
      providerCallId: "retell_dup_check_1",
      idempotencyKey: "retell_retell_dup_check_1",
      status: "in_progress",
      summary: "Call queued for qualification",
      transcript: "Agent: Initial greeting.",
      recordingUrl: "https://api.retellai.com/recordings/initial.wav",
    });

    // Upstream sends completed call with enriched analysis
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any) => {
      return new Response(
        JSON.stringify({
          calls: [
            {
              call_id: "retell_dup_check_1",
              agent_id: AGENT_A,
              to_number: "+14155553333",
              direction: "outbound",
              duration_ms: 120000,
              disconnection_reason: "user_hangup",
              recording_url: "https://api.retellai.com/recordings/final.wav",
              transcript: "Agent: Initial greeting. Customer: Thanks for following up.",
              call_analysis: {
                call_summary: "Customer requested pricing packet.",
                user_sentiment: "Neutral",
                call_outcome: "Info sent",
                cost_cents: 50,
              },
              metadata: { business_id: BIZ_A },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const syncRes = await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({});

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.imported).toBe(0);
    expect(syncRes.body.updated).toBe(1);

    // Verify call count remains 1 (no duplicate rows)
    const calls = await db.select().from(callsTable).where(eq(callsTable.businessId, BIZ_A));
    expect(calls).toHaveLength(1);

    const updated = calls[0];
    expect(updated.status).toBe("completed");
    expect(updated.durationSeconds).toBe(120);
    expect(updated.summary).toBe("Customer requested pricing packet.");
    expect(updated.outcome).toBe("Info sent");
    expect(updated.transcript).toContain("Customer: Thanks for following up.");
  });

  it("4. Concurrent Imports: rejects concurrent sync attempts with 409 conflict", async () => {
    // Seed an actively running sync record
    await db.insert(callSyncsTable).values({
      id: "sync_active_test",
      businessId: BIZ_A,
      status: "running",
      startedAt: new Date(), // Just started
    });

    const res = await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("already running");
  });

  it("5. Failed and Interrupted Sync Jobs: recovers stale jobs and records sanitized errors on failure", async () => {
    // Seed an old stale job (> 10 mins ago)
    const staleDate = new Date(Date.now() - 15 * 60 * 1000);
    await db.insert(callSyncsTable).values({
      id: "sync_stale_1",
      businessId: BIZ_A,
      status: "running",
      startedAt: staleDate,
    });

    // Check status: returns interrupted
    const statusRes = await request(app)
      .get("/api/calls/sync/status")
      .set("x-test-business-id", BIZ_A);

    expect(statusRes.status).toBe(200);
    expect(statusRes.body.status).toBe("interrupted");

    // Next sync should succeed in replacing the stale job
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Connection failed to api.retellai.com with key_abc123secret");
    });

    const failedSyncRes = await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({});

    expect(failedSyncRes.status).toBe(200);
    expect(failedSyncRes.body.status).toBe("failed");
    // Verify error is sanitized without secrets
    expect(failedSyncRes.body.error).not.toContain("key_abc123secret");
    expect(failedSyncRes.body.error).toContain("[REDACTED_KEY]");
  });

  it("6. Tenant Isolation: skips calls belonging to another workspace and isolates queries", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          calls: [
            // Call explicitly marked for Tenant B
            {
              call_id: "retell_tenant_b_call",
              agent_id: AGENT_B,
              to_number: "+13125550222",
              direction: "outbound",
              metadata: { business_id: BIZ_B },
            },
            // Call belonging to Tenant A
            {
              call_id: "retell_tenant_a_call",
              agent_id: AGENT_A,
              to_number: PHONE_A,
              direction: "inbound",
              metadata: { business_id: BIZ_A },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const syncRes = await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({});

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.imported).toBe(1);
    expect(syncRes.body.skipped).toBe(1);

    // Verify Tenant B call was never inserted into Tenant A
    const callsA = await db.select().from(callsTable).where(eq(callsTable.businessId, BIZ_A));
    expect(callsA).toHaveLength(1);
    expect(callsA[0].providerCallId).toBe("retell_tenant_a_call");

    const callsB = await db.select().from(callsTable).where(eq(callsTable.businessId, BIZ_B));
    expect(callsB).toHaveLength(0);
  });

  it("7. Billing Integrity: historical call backfill does not increment voice usage", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          calls: [
            {
              call_id: "retell_bill_check_1",
              agent_id: AGENT_A,
              to_number: PHONE_A,
              from_number: "+14155559999",
              direction: "inbound",
              duration_ms: 180000, // 3 minutes
              disconnection_reason: "user_hangup",
              metadata: { business_id: BIZ_A },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({});

    // Verify usage table was NOT touched by historical sync
    const usageRows = await db.select().from(usageTable).where(eq(usageTable.businessId, BIZ_A));
    expect(usageRows).toHaveLength(0);
  });

  it("8. Call History Filters & Pagination: supports direction, status, search, and pagination headers", async () => {
    const contact1 = "contact_filter_1";
    const contact2 = "contact_filter_2";
    await db.insert(contactsTable).values([
      { id: contact1, businessId: BIZ_A, name: "Alice Wonderland", phone: "+14155551001" },
      { id: contact2, businessId: BIZ_A, name: "Bob Builder", phone: "+14155551002" },
    ]);
    await db.insert(leadsTable).values([
      { id: "lead_f1", businessId: BIZ_A, contactId: contact1, project: "P1", propertyType: "C", budgetLabel: "B", location: "L", timeline: "T" },
      { id: "lead_f2", businessId: BIZ_A, contactId: contact2, project: "P2", propertyType: "C", budgetLabel: "B", location: "L", timeline: "T" },
    ]);
    await db.insert(callsTable).values([
      {
        id: "call_f1",
        businessId: BIZ_A,
        contactId: contact1,
        leadId: "lead_f1",
        direction: "inbound",
        status: "completed",
        provider: "Retell",
        idempotencyKey: "call_f1_idem",
        summary: "Alice inquired about penthouse",
      },
      {
        id: "call_f2",
        businessId: BIZ_A,
        contactId: contact2,
        leadId: "lead_f2",
        direction: "outbound",
        status: "failed",
        provider: "Retell",
        idempotencyKey: "call_f2_idem",
        summary: "Bob did not answer",
      },
    ]);

    // Test search by contact name
    const searchRes = await request(app)
      .get("/api/calls?search=Alice")
      .set("x-test-business-id", BIZ_A);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body).toHaveLength(1);
    expect(searchRes.body[0].lead_name).toBe("Alice Wonderland");
    expect(searchRes.header["x-total-count"]).toBe("1");

    // Test direction filter
    const dirRes = await request(app)
      .get("/api/calls?direction=outbound")
      .set("x-test-business-id", BIZ_A);
    expect(dirRes.status).toBe(200);
    expect(dirRes.body).toHaveLength(1);
    expect(dirRes.body[0].direction).toBe("outbound");

    // Test pagination limit
    const pageRes = await request(app)
      .get("/api/calls?limit=1&page=1")
      .set("x-test-business-id", BIZ_A);
    expect(pageRes.status).toBe(200);
    expect(pageRes.body).toHaveLength(1);
    expect(pageRes.header["x-total-count"]).toBe("2");
    expect(pageRes.header["x-total-pages"]).toBe("2");
    expect(pageRes.header["x-page"]).toBe("1");
  });

  it("9. Rate Limits and Retries: retries Retell API on 429 and succeeds when backoff succeeds", async () => {
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempts++;
      if (attempts === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "0.1" },
        });
      }
      return new Response(
        JSON.stringify({
          calls: [
            {
              call_id: "retell_rate_retry_call",
              agent_id: AGENT_A,
              to_number: PHONE_A,
              direction: "inbound",
              metadata: { business_id: BIZ_A },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const syncRes = await request(app)
      .post("/api/calls/sync")
      .set("x-test-business-id", BIZ_A)
      .send({});

    expect(syncRes.status).toBe(200);
    expect(attempts).toBe(2);
    expect(syncRes.body.imported).toBe(1);
  });
});
