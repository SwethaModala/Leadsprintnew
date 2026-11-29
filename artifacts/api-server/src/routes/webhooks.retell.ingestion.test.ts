import crypto from "node:crypto";
import express, { type Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  businessesTable,
  callsTable,
  contactsTable,
  leadsTable,
  phoneNumbersTable,
  agentsTable,
  providerCredentialsTable,
} from "@workspace/db/schema";
import { createTestDb, pilotBusiness, type TestDb } from "../test/testDb";
import webhooksRouter, { __resetWebhooksDb, __setWebhooksDb } from "./webhooks";
import { tenantEventBus } from "../lib/eventBus";
import { callMonitorManager } from "../lib/callMonitor";

const RETELL_KEY = "test_retell_webhook_key";
const BIZ_PILOT = "business_pilot";
const BIZ_OTHER = "business_other";
const PILOT_PHONE = "+14155552671";
const OTHER_PHONE = "+13125550199";

let db: TestDb;
let app: Express;

function buildApp(): Express {
  const expressApp = express();
  expressApp.use(
    express.json({
      verify: (req, _res, buffer) => {
        (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
      },
    }),
  );
  expressApp.use("/api", webhooksRouter);
  return expressApp;
}

function retellSignedEvent(body: Record<string, unknown>, secret = RETELL_KEY) {
  const raw = Buffer.from(JSON.stringify(body));
  const timestamp = String(Date.now());
  const digest = crypto
    .createHmac("sha256", secret)
    .update(raw.toString("utf8") + timestamp)
    .digest("hex");
  return { raw: raw.toString("utf8"), signature: `v=${timestamp},d=${digest}` };
}

describe("LeadSprint Phase 5A — Retell Automatic Call Ingestion", () => {
  beforeEach(async () => {
    process.env.NODE_ENV = "test";
    process.env.RETELL_API_KEY = RETELL_KEY;
    process.env.RETELL_WEBHOOK_SECRET = RETELL_KEY;

    db = await createTestDb();
    __setWebhooksDb(db as any);
    tenantEventBus.reset();
    callMonitorManager.reset();
    app = buildApp();

    // 1. Seed pilot business
    await db.insert(businessesTable).values(
      pilotBusiness({
        id: BIZ_PILOT,
        name: "Pilot Realty",
        transferNumber: "+12125550199",
      }) as never,
    );

    // 2. Seed other business
    await db.insert(businessesTable).values(
      pilotBusiness({
        id: BIZ_OTHER,
        name: "Other Tenant Homes",
        transferNumber: "+13125550177",
      }) as never,
    );

    // 3. Seed pilot phone number
    await db.insert(phoneNumbersTable).values({
      id: "pn_pilot_1",
      businessId: BIZ_PILOT,
      e164Number: PILOT_PHONE,
      nickname: "Main Pilot Line",
      status: "active",
      provider: "retell",
    });

    // 4. Seed other business phone number
    await db.insert(phoneNumbersTable).values({
      id: "pn_other_1",
      businessId: BIZ_OTHER,
      e164Number: OTHER_PHONE,
      nickname: "Other Line",
      status: "active",
      provider: "retell",
    });
  });

  afterEach(() => {
    __resetWebhooksDb();
    delete process.env.RETELL_API_KEY;
    delete process.env.RETELL_WEBHOOK_SECRET;
  });

  // Scenario 1: Inbound call without business_id resolves using called phone number (to_number)
  it("resolves inbound call without business_id using to_number and auto-provisions contact and lead", async () => {
    const callerPhone = "+19175550184";
    const callId = "call_inbound_test_001";

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        call_type: "web_call",
        direction: "inbound",
        from_number: callerPhone,
        to_number: PILOT_PHONE,
        start_timestamp: Date.now() - 60000,
        end_timestamp: Date.now(),
        duration_ms: 60000,
        disconnection_reason: "user_hangup",
        transcript: "Hello, I am interested in buying a house.",
        call_analysis: {
          call_summary: "Customer called inquiring about properties.",
          user_sentiment: "Positive",
        },
        recording_url: "https://api.retellai.com/recordings/rec_001.mp3",
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res.status);

    // Verify call record in callsTable
    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(callRow).toBeDefined();
    expect(callRow.direction).toBe("inbound");
    expect(callRow.callerNumber).toBe(callerPhone);
    expect(callRow.destinationNumber).toBe(PILOT_PHONE);
    expect(callRow.status).toBe("completed");
    expect(callRow.recordingUrl).toBe("https://api.retellai.com/recordings/rec_001.mp3");

    // Verify contact creation
    const [contact] = await db
      .select()
      .from(contactsTable)
      .where(and(eq(contactsTable.businessId, BIZ_PILOT), eq(contactsTable.id, callRow.contactId)));

    expect(contact).toBeDefined();
    expect(contact.phone).toBe(callerPhone);
    expect(contact.consentStatus).toBe("unknown");
    expect(contact.consentCategory).toBe("inquiry");

    // Verify lead creation
    const [lead] = await db
      .select()
      .from(leadsTable)
      .where(and(eq(leadsTable.businessId, BIZ_PILOT), eq(leadsTable.id, callRow.leadId)));

    expect(lead).toBeDefined();
    expect(lead.status).toBe("contacted");
    expect(lead.source).toBe("Retell Inbound");
    expect(lead.nextAction).toBe("Review call recording & notes");
  });

  // Scenario 2: Outbound call resolves using originating phone number (from_number)
  it("resolves outbound call using originating from_number without metadata.business_id", async () => {
    const destinationPhone = "+19175550184";
    const callId = "call_outbound_test_002";

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "outbound",
        from_number: PILOT_PHONE,
        to_number: destinationPhone,
        start_timestamp: Date.now() - 30000,
        end_timestamp: Date.now(),
        duration_ms: 30000,
        disconnection_reason: "agent_hangup",
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res.status);

    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(callRow).toBeDefined();
    expect(callRow.direction).toBe("outbound");
    expect(callRow.callerNumber).toBe(PILOT_PHONE);
    expect(callRow.destinationNumber).toBe(destinationPhone);
    expect(callRow.status).toBe("completed");
  });

  // Scenario 3: Ambiguous phone number rejects with 409
  it("rejects with 409 when phone numbers belong to different tenants (cross-tenant ambiguity)", async () => {
    const callId = "call_ambiguous_003";

    // from_number is PILOT_PHONE (BIZ_PILOT), to_number is OTHER_PHONE (BIZ_OTHER)
    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        from_number: PILOT_PHONE,
        to_number: OTHER_PHONE,
        direction: "inbound", // or ambiguous
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/ambiguous/i);
  });

  // Scenario 4: Unknown phone number rejects with 404
  it("rejects with 404 when phone number is unknown and no business_id is in metadata", async () => {
    const callId = "call_unknown_004";

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        from_number: "+15550001111",
        to_number: "+15550002222",
        direction: "inbound",
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/unknown phone number/i);
  });

  // Scenario 5: Existing contact is reused on incoming call
  it("reuses existing contact by phone number rather than creating a duplicate", async () => {
    const existingPhone = "+19175550999";
    const existingContactId = "contact_existing_alice";

    // Pre-create contact
    await db.insert(contactsTable).values({
      id: existingContactId,
      businessId: BIZ_PILOT,
      name: "Alice Existing",
      phone: existingPhone,
      consentStatus: "unknown",
      consentCategory: "inquiry",
    });

    const callId = "call_existing_contact_005";
    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: existingPhone,
        to_number: PILOT_PHONE,
        duration_ms: 15000,
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res.status);

    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(callRow).toBeDefined();
    expect(callRow.contactId).toBe(existingContactId);

    // Verify no new contact created
    const contacts = await db
      .select()
      .from(contactsTable)
      .where(and(eq(contactsTable.businessId, BIZ_PILOT), eq(contactsTable.phone, existingPhone)));

    expect(contacts).toHaveLength(1);
  });

  // Scenario 6: New contact and lead created correctly with unknown consent
  it("creates new contact with unknown consent, inquiry category, and derived timezone", async () => {
    const newPhone = "+19175558888"; // NYC area code 917 -> America/New_York
    const callId = "call_new_contact_006";

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: newPhone,
        to_number: PILOT_PHONE,
        duration_ms: 20000,
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res.status);

    const [contact] = await db
      .select()
      .from(contactsTable)
      .where(and(eq(contactsTable.businessId, BIZ_PILOT), eq(contactsTable.phone, newPhone)));

    expect(contact).toBeDefined();
    expect(contact.consentStatus).toBe("unknown");
    expect(contact.consentCategory).toBe("inquiry");
    expect(contact.consentSource).toBe("inbound_call");
    expect(contact.timezone).toBe("America/New_York");
  });

  // Scenario 7: Duplicate webhook does not duplicate contacts, leads, or calls
  it("idempotently handles duplicate webhooks without duplicating contacts, leads, or calls", async () => {
    const callerPhone = "+19175557777";
    const callId = "call_duplicate_007";

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: callerPhone,
        to_number: PILOT_PHONE,
        duration_ms: 30000,
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    // First delivery
    const res1 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res1.status);

    // Second delivery of the exact same event
    const res2 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res2.status);

    const calls = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(calls).toHaveLength(1);

    const contacts = await db
      .select()
      .from(contactsTable)
      .where(and(eq(contactsTable.businessId, BIZ_PILOT), eq(contactsTable.phone, callerPhone)));

    expect(contacts).toHaveLength(1);
  });

  // Scenario 8: Concurrent webhook events do not create duplicates
  it("handles concurrent webhook delivery without duplicating records", async () => {
    const callerPhone = "+19175556666";
    const callId = "call_concurrent_008";

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: callerPhone,
        to_number: PILOT_PHONE,
        duration_ms: 25000,
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    // Send two concurrent requests
    const [res1, res2] = await Promise.all([
      request(app)
        .post("/api/webhooks/retell")
        .set("Content-Type", "application/json")
        .set("x-retell-signature", signature)
        .send(raw),
      request(app)
        .post("/api/webhooks/retell")
        .set("Content-Type", "application/json")
        .set("x-retell-signature", signature)
        .send(raw),
    ]);

    expect([200, 202]).toContain(res1.status);
    expect([200, 202]).toContain(res2.status);

    const calls = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(calls).toHaveLength(1);

    const contacts = await db
      .select()
      .from(contactsTable)
      .where(and(eq(contactsTable.businessId, BIZ_PILOT), eq(contactsTable.phone, callerPhone)));

    expect(contacts).toHaveLength(1);
  });

  // Scenario 9: Missing agent assignment is handled safely without throwing
  it("safely handles calls without agent assignment without throwing", async () => {
    const callId = "call_no_agent_009";

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175555555",
        to_number: PILOT_PHONE,
        agent_id: null,
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res.status);

    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(callRow).toBeDefined();
    expect(callRow.agentId).toBeNull();
  });

  // Scenario 10: Invalid webhook signature returns 401
  it("returns 401 when webhook signature is invalid", async () => {
    const payload = {
      event: "call_ended",
      call: {
        call_id: "call_bad_sig_010",
        direction: "inbound",
        from_number: "+19175554444",
        to_number: PILOT_PHONE,
      },
    };

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", "v=123456789,d=invalid_hmac_signature")
      .send(JSON.stringify(payload));

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalid.*signature/i);
  });

  // Scenario 11: Agent mapping works when Retell agent_id is present
  it("maps remote Retell agent_id to local agent record", async () => {
    const localAgentId = "agt_local_pilot_1";
    const retellAgentId = "agent_retell_mapped_999";

    await db.insert(agentsTable).values({
      id: localAgentId,
      businessId: BIZ_PILOT,
      name: "Pilot Agent",
      useCase: "real_estate",
      status: "published",
      retellAgentId: retellAgentId,
    });

    const callId = "call_agent_mapped_011";
    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175553333",
        to_number: PILOT_PHONE,
        agent_id: retellAgentId,
      },
    };

    const { raw, signature } = retellSignedEvent(payload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", signature)
      .send(raw);

    expect([200, 202]).toContain(res.status);

    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(callRow).toBeDefined();
    expect(callRow.agentId).toBe(localAgentId);
  });

  // Scenario 12: call_started arriving after call_ended does not regress terminal call status
  it("does not regress call status to in_progress when call_started arrives after call_ended", async () => {
    const callId = "call_out_of_order_012";

    // 1. call_ended arrives first
    const endedPayload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175552222",
        to_number: PILOT_PHONE,
        start_timestamp: Date.now() - 45000,
        end_timestamp: Date.now(),
        duration_ms: 45000,
        disconnection_reason: "user_hangup",
      },
    };

    const endedSigned = retellSignedEvent(endedPayload);

    const res1 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", endedSigned.signature)
      .send(endedSigned.raw);

    expect([200, 202]).toContain(res1.status);

    const [callAfterEnd] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    expect(callAfterEnd.status).toBe("completed");

    // 2. Delayed call_started arrives
    const startedPayload = {
      event: "call_started",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175552222",
        to_number: PILOT_PHONE,
        start_timestamp: Date.now() - 45000,
      },
    };

    const startedSigned = retellSignedEvent(startedPayload);

    const res2 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", startedSigned.signature)
      .send(startedSigned.raw);

    expect([200, 202]).toContain(res2.status);

    const [callAfterStart] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_PILOT), eq(callsTable.providerCallId, callId)));

    // Status MUST remain completed and not regress to in_progress
    expect(callAfterStart.status).toBe("completed");
  });
});
