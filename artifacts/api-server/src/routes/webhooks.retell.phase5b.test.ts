import crypto from "node:crypto";
import express, { type Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  businessesTable,
  callsTable,
  contactsTable,
  leadsTable,
  phoneNumbersTable,
  usageTable,
} from "@workspace/db/schema";
import { createTestDb, pilotBusiness, type TestDb } from "../test/testDb";
import webhooksRouter, { __resetWebhooksDb, __setWebhooksDb } from "./webhooks";
import leadsprintRouter, { __resetLeadsprintDb, __setLeadsprintDb } from "./leadsprint";
import { tenantEventBus } from "../lib/eventBus";
import { callMonitorManager } from "../lib/callMonitor";

const RETELL_KEY = "test_retell_webhook_key";
const BIZ_A = "biz_phase5b_alpha";
const BIZ_B = "biz_phase5b_beta";
const PHONE_A = "+14155552671";
const PHONE_B = "+13125550199";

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
  expressApp.use((req, _res, next) => {
    const userId = req.get("x-test-user-id");
    const businessId = req.get("x-test-business-id");
    const role = req.get("x-test-role");
    if (userId) req.leadSprintUserId = userId;
    if (businessId) req.leadSprintBusinessId = businessId;
    if (role) req.leadSprintRole = role as never;
    next();
  });
  expressApp.use("/api", webhooksRouter);
  expressApp.use("/api", leadsprintRouter);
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

describe("LeadSprint Phase 5B — Retell Transcripts, Recordings and Structured Call Analysis", () => {
  beforeEach(async () => {
    process.env.NODE_ENV = "test";
    process.env.RETELL_API_KEY = RETELL_KEY;
    process.env.RETELL_WEBHOOK_SECRET = RETELL_KEY;

    db = await createTestDb();
    __setWebhooksDb(db as any);
    __setLeadsprintDb(db as any);
    tenantEventBus.reset();
    callMonitorManager.reset();
    app = buildApp();

    // 1. Seed businesses
    await db.insert(businessesTable).values([
      pilotBusiness({ id: BIZ_A, name: "Alpha Pilot Realty", transferNumber: "+12125550199" }) as never,
      pilotBusiness({ id: BIZ_B, name: "Beta Homes", transferNumber: "+13125550177" }) as never,
    ]);

    // 2. Seed provisioned phone numbers
    await db.insert(phoneNumbersTable).values([
      {
        id: "pn_phase5b_a",
        businessId: BIZ_A,
        e164Number: PHONE_A,
        nickname: "Alpha Main Line",
        status: "active",
        provider: "retell",
      },
      {
        id: "pn_phase5b_b",
        businessId: BIZ_B,
        e164Number: PHONE_B,
        nickname: "Beta Line",
        status: "active",
        provider: "retell",
      },
    ]);
  });

  afterEach(() => {
    __resetWebhooksDb();
    __resetLeadsprintDb();
    delete process.env.RETELL_API_KEY;
    delete process.env.RETELL_WEBHOOK_SECRET;
    vi.restoreAllMocks();
  });

  // 1. Complete transcript persistence (readable text + structured JSON)
  it("captures complete transcript text and structured JSON preserving speaker turns and timestamps", async () => {
    const callId = "retell_transcript_001";
    const transcriptTurns = [
      { role: "agent", content: "Good morning! How can I help you?", start_timestamp: 1000, end_timestamp: 3000 },
      { role: "user", content: "Hi, I am interested in a 3 bedroom apartment.", start_timestamp: 3500, end_timestamp: 6500 },
      { role: "agent", content: "Wonderful, what is your budget range?", start_timestamp: 7000, end_timestamp: 9000 },
    ];

    const payload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        duration_ms: 30000,
        start_timestamp: Date.now() - 30000,
        end_timestamp: Date.now(),
        disconnection_reason: "user_hangup",
        transcript_object: transcriptTurns,
        recording_url: "https://api.retellai.com/recordings/rec_001.mp3",
        call_analysis: {
          call_summary: "Customer called inquiring about a 3-bedroom apartment.",
          user_sentiment: "Positive",
        },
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
      .where(and(eq(callsTable.businessId, BIZ_A), eq(callsTable.providerCallId, callId)));

    expect(callRow).toBeDefined();
    expect(callRow.transcript).toContain("Agent: Good morning!");
    expect(callRow.transcript).toContain("User: Hi, I am interested in a 3 bedroom apartment.");
    expect(Array.isArray(callRow.transcriptJson)).toBe(true);
    expect(callRow.transcriptJson).toHaveLength(3);
    expect(callRow.transcriptJson![0]).toMatchObject({ role: "agent", content: "Good morning! How can I help you?" });
  });

  // 2. transcript_updated event handling
  it("updates conversation transcript in real-time on transcript_updated without altering call status or billing", async () => {
    const callId = "retell_transcript_stream_002";

    // First call_started
    const startedPayload = {
      event: "call_started",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        start_timestamp: Date.now(),
      },
    };
    const startEvent = retellSignedEvent(startedPayload);
    await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", startEvent.signature)
      .send(startEvent.raw);

    // Mid-call transcript_updated arrives
    const updatedTurns = [
      { role: "agent", content: "Hello! Welcome to Alpha Realty." },
      { role: "user", content: "I'd like to schedule a tour." },
    ];
    const transcriptPayload = {
      event: "transcript_updated",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        transcript_object: updatedTurns,
      },
    };
    const updateEvent = retellSignedEvent(transcriptPayload);

    const res = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", updateEvent.signature)
      .send(updateEvent.raw);

    expect([200, 202]).toContain(res.status);

    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_A), eq(callsTable.providerCallId, callId)));

    // Status MUST remain in_progress (not completed or failed)
    expect(callRow.status).toBe("in_progress");
    expect(callRow.transcript).toContain("Hello! Welcome to Alpha Realty.");
    expect(callRow.transcriptJson).toHaveLength(2);
  });

  // 3. Structured call analysis persistence
  it("captures and persists summary, sentiment, success state, outcome, custom data, and cost", async () => {
    const callId = "retell_analysis_003";

    const payload = {
      event: "call_analyzed",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        duration_ms: 120000,
        start_timestamp: Date.now() - 120000,
        end_timestamp: Date.now(),
        disconnection_reason: "user_hangup",
        call_cost: { combined_cost: 0.40 },
        call_analysis: {
          call_summary: "High-intent buyer looking for immediate closing on luxury loft.",
          user_sentiment: "Positive",
          call_successful: true,
          call_outcome: "Qualified & Interested",
          custom_analysis_data: {
            budget: "$2.5M",
            property_type: "Loft",
            pre_approved: true,
          },
        },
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
      .where(and(eq(callsTable.businessId, BIZ_A), eq(callsTable.providerCallId, callId)));

    expect(callRow).toBeDefined();
    expect(callRow.summary).toBe("High-intent buyer looking for immediate closing on luxury loft.");
    expect(callRow.outcome).toBe("Qualified & Interested");

    const meta = callRow.metadata as Record<string, unknown>;
    const analysis = meta.call_analysis as Record<string, unknown>;
    expect(analysis).toBeDefined();
    expect(analysis.user_sentiment).toBe("Positive");
    expect(analysis.call_successful).toBe(true);
    expect(analysis.cost_cents).toBe(40);
    expect(analysis.custom_analysis_data).toMatchObject({
      budget: "$2.5M",
      property_type: "Loft",
      pre_approved: true,
    });
  });

  // 4. Secure recording authorization and audio proxying
  it("provides authenticated tenant-scoped recording audio proxying and hides raw provider URL", async () => {
    const callId = "call_rec_test_004";
    const providerAudioUrl = "https://api.retellai.com/recordings/super_secret_audio_123.mp3";

    // Insert call with provider recording URL for Tenant A
    await db.insert(contactsTable).values({
      id: "cont_rec_4",
      businessId: BIZ_A,
      name: "Marcus Prospect",
      phone: "+19175550184",
    });
    await db.insert(leadsTable).values({
      id: "lead_rec_4",
      businessId: BIZ_A,
      contactId: "cont_rec_4",
      project: "Test Project",
      propertyType: "Condo",
      budgetLabel: "$1M",
      location: "New York",
      timeline: "ASAP",
    });
    await db.insert(callsTable).values({
      id: callId,
      businessId: BIZ_A,
      contactId: "cont_rec_4",
      leadId: "lead_rec_4",
      provider: "Retell",
      providerCallId: "retell_call_rec_4",
      idempotencyKey: "retell_rec_4",
      status: "completed",
      recordingUrl: providerAudioUrl,
    });

    // Mock global fetch for upstream recording
    const fakeAudioBuffer = Buffer.from("ID3-FAKE-MP3-AUDIO-DATA-STREAM");
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (url: any) => {
      expect(String(url)).toBe(providerAudioUrl);
      return new Response(fakeAudioBuffer, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg", "Content-Length": String(fakeAudioBuffer.length) },
      });
    });

    // 1. Fetch Call DTO: verify raw Retell URL is NOT exposed
    const dtoRes = await request(app)
      .get(`/api/calls/${callId}`)
      .set("x-test-business-id", BIZ_A)
      .set("x-test-user-id", "user_alpha")
      .set("x-test-role", "admin");

    expect(dtoRes.status).toBe(200);
    expect(dtoRes.body.has_recording).toBe(true);
    expect(dtoRes.body.recording_url).toBe(`/api/calls/${callId}/recording`);
    expect(dtoRes.body.recording_url).not.toContain("api.retellai.com");

    // 2. Play/stream recording audio
    const streamRes = await request(app)
      .get(`/api/calls/${callId}/recording`)
      .set("x-test-business-id", BIZ_A)
      .set("x-test-user-id", "user_alpha")
      .set("x-test-role", "admin");

    expect(streamRes.status).toBe(200);
    expect(streamRes.headers["content-type"]).toContain("audio/mpeg");
  });

  // 5. Cross-tenant recording access rejection
  it("rejects unauthorized cross-tenant recording playback with 404", async () => {
    const callId = "call_rec_tenant_a";
    await db.insert(contactsTable).values({
      id: "cont_rec_a",
      businessId: BIZ_A,
      name: "Marcus Prospect",
      phone: "+19175550184",
    });
    await db.insert(leadsTable).values({
      id: "lead_rec_a",
      businessId: BIZ_A,
      contactId: "cont_rec_a",
      project: "Test Project",
      propertyType: "Condo",
      budgetLabel: "$1M",
      location: "New York",
      timeline: "ASAP",
    });
    await db.insert(callsTable).values({
      id: callId,
      businessId: BIZ_A,
      contactId: "cont_rec_a",
      leadId: "lead_rec_a",
      provider: "Retell",
      idempotencyKey: "retell_rec_a",
      status: "completed",
      recordingUrl: "https://api.retellai.com/recordings/alpha_only.mp3",
    });

    // Tenant B attempts to fetch Tenant A's recording
    const res = await request(app)
      .get(`/api/calls/${callId}/recording`)
      .set("x-test-business-id", BIZ_B)
      .set("x-test-user-id", "user_beta")
      .set("x-test-role", "admin");

    expect(res.status).toBe(404);
  });

  // 6. Duplicate call_analyzed events
  it("handles duplicate call_analyzed events idempotently without double-billing", async () => {
    const callId = "call_duplicate_analyzed_006";

    const payload = {
      event: "call_analyzed",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        duration_ms: 60000,
        start_timestamp: Date.now() - 60000,
        end_timestamp: Date.now(),
        disconnection_reason: "user_hangup",
        call_analysis: { call_summary: "Inquiry about villas" },
      },
    };

    const event1 = retellSignedEvent(payload);
    const res1 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", event1.signature)
      .send(event1.raw);
    expect([200, 202]).toContain(res1.status);

    const event2 = retellSignedEvent(payload);
    const res2 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", event2.signature)
      .send(event2.raw);
    expect([200, 202]).toContain(res2.status);

    // Verify usage billed exactly once
    const usageRows = await db.select().from(usageTable).where(eq(usageTable.businessId, BIZ_A));
    expect(usageRows).toHaveLength(1);
    expect(Number(usageRows[0].voiceMinutes)).toBeCloseTo(1.0, 2);
  });

  // 7. Out-of-order webhook events (call_analyzed arriving before call_ended)
  it("handles call_analyzed arriving before call_ended and merges metrics cleanly", async () => {
    const callId = "call_out_of_order_analyzed_007";

    // 1. call_analyzed arrives first with analysis and transcript
    const analyzedPayload = {
      event: "call_analyzed",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        duration_ms: 60000,
        start_timestamp: Date.now() - 60000,
        end_timestamp: Date.now(),
        disconnection_reason: "user_hangup",
        transcript: "Agent: Welcome!\nUser: Hello there.",
        call_analysis: {
          call_summary: "Early analyzed summary.",
          user_sentiment: "Positive",
        },
      },
    };
    const analyzedSigned = retellSignedEvent(analyzedPayload);
    const res1 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", analyzedSigned.signature)
      .send(analyzedSigned.raw);
    expect([200, 202]).toContain(res1.status);

    // 2. Later call_ended arrives with recording_url
    const endedPayload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        duration_ms: 60000,
        start_timestamp: Date.now() - 60000,
        end_timestamp: Date.now(),
        disconnection_reason: "user_hangup",
        recording_url: "https://api.retellai.com/recordings/late_ended.mp3",
      },
    };
    const endedSigned = retellSignedEvent(endedPayload);
    const res2 = await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", endedSigned.signature)
      .send(endedSigned.raw);
    expect([200, 202]).toContain(res2.status);

    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_A), eq(callsTable.providerCallId, callId)));

    expect(callRow.status).toBe("completed");
    expect(callRow.summary).toBe("Early analyzed summary.");
    expect(callRow.recordingUrl).toBe("https://api.retellai.com/recordings/late_ended.mp3");
    expect(callRow.transcript).toContain("Welcome!");
  });

  // 8. Missing analysis fields preserving existing data (monotonic preservation)
  it("never allows missing analysis fields in later events to erase previously stored analysis values", async () => {
    const callId = "call_monotonic_analysis_008";

    // 1. First event contains rich analysis
    const richPayload = {
      event: "call_analyzed",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        duration_ms: 60000,
        start_timestamp: Date.now() - 60000,
        end_timestamp: Date.now(),
        disconnection_reason: "user_hangup",
        recording_url: "https://api.retellai.com/recordings/rich.mp3",
        transcript: "Agent: Hi!\nUser: Interested in buying.",
        call_analysis: {
          call_summary: "Detailed customer requirements.",
          user_sentiment: "Positive",
          call_successful: true,
          call_outcome: "Qualified",
          custom_analysis_data: { budget: "$1.2M" },
        },
      },
    };
    const richEvent = retellSignedEvent(richPayload);
    await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", richEvent.signature)
      .send(richEvent.raw);

    // 2. Later event carries empty/null analysis data
    const sparsePayload = {
      event: "call_ended",
      call: {
        call_id: callId,
        direction: "inbound",
        from_number: "+19175550184",
        to_number: PHONE_A,
        duration_ms: 60000,
        call_analysis: null,
      },
    };
    const sparseEvent = retellSignedEvent(sparsePayload);
    await request(app)
      .post("/api/webhooks/retell")
      .set("Content-Type", "application/json")
      .set("x-retell-signature", sparseEvent.signature)
      .send(sparseEvent.raw);

    const [callRow] = await db
      .select()
      .from(callsTable)
      .where(and(eq(callsTable.businessId, BIZ_A), eq(callsTable.providerCallId, callId)));

    expect(callRow.summary).toBe("Detailed customer requirements.");
    expect(callRow.outcome).toBe("Qualified");
    expect(callRow.recordingUrl).toBe("https://api.retellai.com/recordings/rich.mp3");

    const meta = callRow.metadata as Record<string, unknown>;
    const analysis = meta.call_analysis as Record<string, unknown>;
    expect(analysis.user_sentiment).toBe("Positive");
    expect(analysis.call_successful).toBe(true);
    expect(analysis.custom_analysis_data).toMatchObject({ budget: "$1.2M" });
  });
});
