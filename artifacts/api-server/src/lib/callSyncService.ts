/**
 * Phase 5C — Retell Historical Call Backfill & Automatic Synchronisation Service.
 *
 * Implements reliable, idempotent, tenant-scoped call backfill and synchronization.
 * Preserves existing webhook security and exactly-once billing behavior.
 */

import crypto from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  agentsTable,
  businessesTable,
  callSyncsTable,
  callsTable,
  contactsTable,
  leadsTable,
  phoneNumbersTable,
  db as defaultDb,
} from "@workspace/db";
import { getTenantRetellKey } from "../routes/agents";
import { extractCallAnalysisData, extractTranscriptData } from "../routes/webhooks";
import {
  listRetellCalls,
  type RetellCallResponseItem,
} from "./retellAgentService";
import { normalizePhone } from "./suppression";
import { timezoneForPhoneNumber } from "./areaCodeTimezones";
import { ProviderNotConfiguredError, ProviderRequestError } from "./providers";

export type Database = typeof defaultDb;
let db: Database = defaultDb;

export function __setCallSyncDb(next: Database): void {
  db = next;
}

export function __resetCallSyncDb(): void {
  db = defaultDb;
}

export interface SyncRetellCallsOptions {
  startDate?: string | Date;
  endDate?: string | Date;
  agentId?: string;
  limit?: number;
  maxCalls?: number;
}

export interface CallSyncResultDto {
  sync_id: string;
  status: "running" | "completed" | "failed" | "interrupted";
  imported: number;
  updated: number;
  skipped: number;
  total_fetched: number;
  started_at: string;
  completed_at: string | null;
  error: string | null;
}

export interface CallSyncStatusDto {
  sync_id: string | null;
  status: "idle" | "running" | "completed" | "failed" | "interrupted";
  last_synced_at: string | null;
  imported: number | null;
  updated: number | null;
  skipped: number | null;
  total_fetched: number | null;
  error: string | null;
}

const STALE_SYNC_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

function sanitizeErrorMessage(msg: string): string {
  // Strip anything that looks like an API key or auth token
  return msg
    .replace(/key_[a-zA-Z0-9_\-]+/g, "[REDACTED_KEY]")
    .replace(/Bearer\s+[a-zA-Z0-9_\-\.]+/gi, "Bearer [REDACTED]")
    .replace(/secret_[a-zA-Z0-9_\-]+/g, "[REDACTED_SECRET]")
    .slice(0, 500);
}

/**
 * Get latest sync status for a tenant workspace.
 */
export async function getLatestCallSyncStatus(businessId: string): Promise<CallSyncStatusDto> {
  const [latest] = await db
    .select()
    .from(callSyncsTable)
    .where(eq(callSyncsTable.businessId, businessId))
    .orderBy(desc(callSyncsTable.createdAt))
    .limit(1);

  if (!latest) {
    return {
      sync_id: null,
      status: "idle",
      last_synced_at: null,
      imported: 0,
      updated: 0,
      skipped: 0,
      total_fetched: 0,
      error: null,
    };
  }

  let effectiveStatus = latest.status as "running" | "completed" | "failed" | "interrupted";
  if (effectiveStatus === "running") {
    const elapsed = Date.now() - new Date(latest.startedAt).getTime();
    if (elapsed > STALE_SYNC_TIMEOUT_MS) {
      effectiveStatus = "interrupted";
    }
  }

  // Find last successful completed sync timestamp
  let lastCompletedAt: string | null = latest.status === "completed" ? latest.completedAt?.toISOString() ?? null : null;
  if (!lastCompletedAt) {
    const [lastCompleted] = await db
      .select({ completedAt: callSyncsTable.completedAt })
      .from(callSyncsTable)
      .where(and(eq(callSyncsTable.businessId, businessId), eq(callSyncsTable.status, "completed")))
      .orderBy(desc(callSyncsTable.completedAt))
      .limit(1);
    if (lastCompleted?.completedAt) {
      lastCompletedAt = lastCompleted.completedAt.toISOString();
    }
  }

  return {
    sync_id: latest.id,
    status: effectiveStatus,
    last_synced_at: lastCompletedAt,
    imported: latest.importedCount,
    updated: latest.updatedCount,
    skipped: latest.skippedCount,
    total_fetched: latest.totalFetched,
    error: latest.errorDetails,
  };
}

/**
 * Execute Retell call synchronization and historical backfill for a tenant.
 */
export async function syncRetellCallsForBusiness(
  businessId: string,
  options: SyncRetellCallsOptions = {},
): Promise<CallSyncResultDto> {
  // 1. Verify business existence
  const [business] = await db
    .select()
    .from(businessesTable)
    .where(eq(businessesTable.id, businessId))
    .limit(1);

  if (!business) {
    throw new Error(`Business not found: ${businessId}`);
  }

  // 2. Resolve tenant-scoped Retell API credentials
  const apiKey = await getTenantRetellKey(businessId);
  if (!apiKey) {
    throw new ProviderNotConfiguredError("Retell", ["RETELL_API_KEY"]);
  }

  // 3. Concurrency check and job creation using advisory lock
  const syncId = `sync_${crypto.randomUUID().slice(0, 12)}`;
  let syncRecordCreated = false;

  await db.transaction(async (tx) => {
    // Acquire business-scoped advisory lock for sync
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('retell_call_sync:' || ${businessId}))`);

    // Check for any currently running sync
    const [runningSync] = await tx
      .select()
      .from(callSyncsTable)
      .where(and(eq(callSyncsTable.businessId, businessId), eq(callSyncsTable.status, "running")))
      .orderBy(desc(callSyncsTable.startedAt))
      .limit(1);

    if (runningSync) {
      const elapsed = Date.now() - new Date(runningSync.startedAt).getTime();
      if (elapsed <= STALE_SYNC_TIMEOUT_MS) {
        const conflictErr = new Error("A call synchronization job is already running for this workspace.");
        (conflictErr as any).statusCode = 409;
        throw conflictErr;
      }
      // If older than 10 mins, mark previous stale job as interrupted
      await tx
        .update(callSyncsTable)
        .set({ status: "interrupted", completedAt: new Date() })
        .where(eq(callSyncsTable.id, runningSync.id));
    }

    // Insert new sync run
    await tx.insert(callSyncsTable).values({
      id: syncId,
      businessId,
      provider: "Retell",
      status: "running",
      startedAt: new Date(),
      totalFetched: 0,
      importedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      metadata: {
        agentId: options.agentId ?? null,
        startDate: options.startDate ? new Date(options.startDate).toISOString() : null,
        endDate: options.endDate ? new Date(options.endDate).toISOString() : null,
      },
    });
    syncRecordCreated = true;
  });

  // 4. Resolve tenant agents and phone numbers for attribution and matching
  const tenantAgents = await db
    .select({ id: agentsTable.id, retellAgentId: agentsTable.retellAgentId })
    .from(agentsTable)
    .where(eq(agentsTable.businessId, businessId));

  const tenantPhones = await db
    .select({
      id: phoneNumbersTable.id,
      e164Number: phoneNumbersTable.e164Number,
      inboundAgentId: phoneNumbersTable.inboundAgentId,
      outboundAgentId: phoneNumbersTable.outboundAgentId,
    })
    .from(phoneNumbersTable)
    .where(eq(phoneNumbersTable.businessId, businessId));

  const agentIdToDbMap = new Map<string, string>();
  for (const ag of tenantAgents) {
    if (ag.retellAgentId) {
      agentIdToDbMap.set(ag.retellAgentId, ag.id);
    }
  }

  const phoneMap = new Map<string, (typeof tenantPhones)[0]>();
  for (const ph of tenantPhones) {
    phoneMap.set(ph.e164Number, ph);
  }

  // If options.agentId is provided, verify it belongs to this tenant
  if (options.agentId && !agentIdToDbMap.has(options.agentId)) {
    // If agent is not mapped in tenant's agentsTable, check businesses.retellAgentId
    if (business.retellAgentId !== options.agentId) {
      const err = new Error("Selected agent does not belong to this workspace.");
      (err as any).statusCode = 400;
      throw err;
    }
  }

  const batchLimit = Math.min(100, Math.max(1, options.limit ?? 50));
  const maxCallsToFetch = Math.min(2000, Math.max(1, options.maxCalls ?? 500));

  let totalFetched = 0;
  let importedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let paginationKey: string | undefined = undefined;

  const startTimestampMs = options.startDate ? new Date(options.startDate).getTime() : undefined;
  const endTimestampMs = options.endDate ? new Date(options.endDate).getTime() : undefined;

  try {
    while (totalFetched < maxCallsToFetch) {
      const pageResult = await listRetellCalls({
        apiKey,
        limit: Math.min(batchLimit, maxCallsToFetch - totalFetched),
        pagination_key: paginationKey,
        agent_id: options.agentId ? [options.agentId] : undefined,
        after_start_timestamp: startTimestampMs,
        before_start_timestamp: endTimestampMs,
        sort_order: "descending",
      });

      const callsPage = pageResult.calls;
      if (!callsPage || callsPage.length === 0) {
        break;
      }

      totalFetched += callsPage.length;

      for (const retellCall of callsPage) {
        const callId = retellCall.call_id;
        if (!callId) {
          skippedCount++;
          continue;
        }

        const metadata = (retellCall.metadata && typeof retellCall.metadata === "object"
          ? retellCall.metadata
          : {}) as Record<string, unknown>;

        // Strict Tenant Isolation:
        // 1. If metadata.business_id exists, it MUST match this businessId
        const metaBusinessId = typeof metadata.business_id === "string" ? metadata.business_id.trim() : null;
        if (metaBusinessId && metaBusinessId !== businessId) {
          skippedCount++;
          continue;
        }

        // 2. Attribution verification when metadata is absent
        const rawDirection = typeof retellCall.direction === "string"
          ? retellCall.direction
          : typeof retellCall.call_type === "string" && retellCall.call_type.startsWith("inbound")
            ? "inbound"
            : "outbound";
        const callDirection = rawDirection === "inbound" ? "inbound" : "outbound";

        const market = business.market === "IN" ? "IN" : "US";
        const normTo = retellCall.to_number ? normalizePhone(retellCall.to_number, market) : "";
        const normFrom = retellCall.from_number ? normalizePhone(retellCall.from_number, market) : "";

        const matchedPhone = callDirection === "inbound" ? phoneMap.get(normTo) : phoneMap.get(normFrom);
        const hasMatchedAgent = retellCall.agent_id ? agentIdToDbMap.has(retellCall.agent_id) : false;

        // If metadata is absent, call must associate with at least one tenant agent or phone number
        if (!metaBusinessId && !matchedPhone && !hasMatchedAgent) {
          skippedCount++;
          continue;
        }

        const counterpartyNumber = callDirection === "inbound" ? normFrom : normTo;
        const resolvedAgentId = retellCall.agent_id
          ? agentIdToDbMap.get(retellCall.agent_id) ?? null
          : (callDirection === "inbound" ? matchedPhone?.inboundAgentId : matchedPhone?.outboundAgentId) ?? null;

        const startMs = typeof retellCall.start_timestamp === "number" ? retellCall.start_timestamp : undefined;
        const endMs = typeof retellCall.end_timestamp === "number" ? retellCall.end_timestamp : undefined;
        const durationMs = typeof retellCall.duration_ms === "number" ? retellCall.duration_ms : undefined;
        const durationSec = typeof durationMs === "number" ? Math.max(0, Math.round(durationMs / 1000)) : null;
        const disconnectionReason = typeof retellCall.disconnection_reason === "string" ? retellCall.disconnection_reason : null;

        const transcriptData = extractTranscriptData(retellCall as unknown as Record<string, unknown>);
        const analysisData = extractCallAnalysisData(retellCall as unknown as Record<string, unknown>);

        const isFailedReason = disconnectionReason && [
          "dial_failed", "dial_busy", "dial_no_answer", "invalid_number", "error", "voicemail_reached"
        ].includes(disconnectionReason);
        const resolvedStatus = isFailedReason ? "failed" : "completed";

        await db.transaction(async (tx) => {
          // Check if call already exists
          const [existingCall] = await tx
            .select()
            .from(callsTable)
            .where(and(eq(callsTable.businessId, businessId), eq(callsTable.providerCallId, callId)))
            .limit(1);

          if (existingCall) {
            // Monotonic reconciliation: update existing call without overwriting valid data with empty
            const updates: Record<string, unknown> = {};

            // If existing call was non-terminal, update to terminal
            if (existingCall.status !== "completed" && existingCall.status !== "failed") {
              updates.status = resolvedStatus;
            }

            if (!existingCall.endedAt && endMs) {
              updates.endedAt = new Date(endMs);
            }
            if ((existingCall.durationSeconds === null || existingCall.durationSeconds === undefined) && durationSec !== null) {
              updates.durationSeconds = durationSec;
            }
            if (!existingCall.disconnectionReason && disconnectionReason) {
              updates.disconnectionReason = disconnectionReason;
            }
            if (retellCall.recording_url && (!existingCall.recordingUrl || existingCall.recordingUrl !== retellCall.recording_url)) {
              updates.recordingUrl = retellCall.recording_url;
            }
            if (transcriptData.transcript && (!existingCall.transcript || transcriptData.transcript.length >= existingCall.transcript.length)) {
              updates.transcript = transcriptData.transcript;
            }
            if (transcriptData.transcriptJson && (!existingCall.transcriptJson || transcriptData.transcriptJson.length >= (existingCall.transcriptJson?.length ?? 0))) {
              updates.transcriptJson = transcriptData.transcriptJson;
            }
            if (!existingCall.agentId && resolvedAgentId) {
              updates.agentId = resolvedAgentId;
            }
            if (!existingCall.phoneNumberId && matchedPhone?.id) {
              updates.phoneNumberId = matchedPhone.id;
            }

            // Monotonically merge metadata & call_analysis
            const existingMetadata = (existingCall.metadata && typeof existingCall.metadata === "object"
              ? existingCall.metadata
              : {}) as Record<string, unknown>;
            const existingAnalysis = (existingMetadata.call_analysis && typeof existingMetadata.call_analysis === "object"
              ? existingMetadata.call_analysis
              : {}) as Record<string, unknown>;

            const mergedAnalysis = {
              ...existingAnalysis,
              ...(analysisData.summary ? { summary: analysisData.summary } : {}),
              ...(analysisData.user_sentiment ? { user_sentiment: analysisData.user_sentiment } : {}),
              ...(analysisData.call_successful !== null ? { call_successful: analysisData.call_successful } : {}),
              ...(analysisData.call_outcome ? { call_outcome: analysisData.call_outcome } : {}),
              ...(analysisData.cost_cents !== null ? { cost_cents: analysisData.cost_cents } : {}),
              ...(analysisData.custom_analysis_data ? { custom_analysis_data: analysisData.custom_analysis_data } : {}),
            };

            updates.metadata = {
              ...existingMetadata,
              ...metadata,
              retell_agent_id: retellCall.agent_id ?? existingMetadata.retell_agent_id ?? null,
              call_analysis: mergedAnalysis,
              last_synced_at: new Date().toISOString(),
            };

            if (analysisData.summary && (!existingCall.summary || existingCall.summary.startsWith("Call queued"))) {
              updates.summary = analysisData.summary;
            }
            if (analysisData.call_outcome && (!existingCall.outcome || existingCall.outcome === "Queued")) {
              updates.outcome = analysisData.call_outcome;
            }

            if (Object.keys(updates).length > 0) {
              await tx.update(callsTable).set(updates).where(eq(callsTable.id, existingCall.id));
            }

            updatedCount++;
          } else {
            // New backfilled call: resolve/create contact and lead
            let contactId: string;
            let leadId: string;

            if (counterpartyNumber) {
              await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${businessId} || ':' || ${counterpartyNumber}))`);
              const [existingContact] = await tx
                .select()
                .from(contactsTable)
                .where(and(eq(contactsTable.businessId, businessId), eq(contactsTable.phone, counterpartyNumber)))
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
                      : typeof retellCall.customer_number === "string" && retellCall.customer_number.trim()
                        ? `Contact ${retellCall.customer_number.slice(-4)}`
                        : callDirection === "inbound"
                          ? `Inbound Caller ${counterpartyNumber.slice(-4)}`
                          : `Contact ${counterpartyNumber.slice(-4)}`;

                await tx.insert(contactsTable).values({
                  id: contactId,
                  businessId,
                  name: callerName,
                  phone: counterpartyNumber,
                  timezone: timezoneForPhoneNumber(counterpartyNumber, market),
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
                businessId,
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
              .where(and(eq(leadsTable.businessId, businessId), eq(leadsTable.contactId, contactId)))
              .orderBy(desc(leadsTable.createdAt))
              .limit(1);

            if (existingLead) {
              leadId = existingLead.id;
            } else {
              leadId = `lead_${crypto.randomUUID().slice(0, 12)}`;
              await tx.insert(leadsTable).values({
                id: leadId,
                businessId,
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

            const newCallId = `call_${crypto.randomUUID().slice(0, 12)}`;
            await tx
              .insert(callsTable)
              .values({
                id: newCallId,
                businessId,
                contactId,
                leadId,
                provider: "Retell",
                providerCallId: callId,
                idempotencyKey: `retell_${callId}`,
                status: resolvedStatus,
                direction: callDirection,
                callerNumber: normFrom || null,
                destinationNumber: normTo || null,
                agentId: resolvedAgentId,
                phoneNumberId: matchedPhone?.id ?? null,
                startedAt: startMs ? new Date(startMs) : new Date(),
                connectedAt: startMs ? new Date(startMs) : null,
                endedAt: endMs ? new Date(endMs) : new Date(),
                durationSeconds: durationSec,
                summary: analysisData.summary ?? (typeof retellCall.call_analysis === "string" ? retellCall.call_analysis : "Retell call synchronized."),
                outcome: analysisData.call_outcome ?? "Queued",
                disconnectionReason: disconnectionReason,
                transcript: transcriptData.transcript,
                transcriptJson: transcriptData.transcriptJson,
                recordingUrl: typeof retellCall.recording_url === "string" ? retellCall.recording_url : null,
                metadata: {
                  retell_agent_id: retellCall.agent_id ?? null,
                  call_analysis: { ...analysisData },
                  backfilled: true,
                  synced_at: new Date().toISOString(),
                  ...metadata,
                },
              })
              .onConflictDoNothing({
                target: [callsTable.businessId, callsTable.provider, callsTable.providerCallId],
              });

            importedCount++;
          }
        });
      }

      paginationKey = pageResult.pagination_key;
      if (!paginationKey) {
        break;
      }
    }

    // Complete sync job
    const completedAt = new Date();
    await db
      .update(callSyncsTable)
      .set({
        status: "completed",
        completedAt,
        totalFetched,
        importedCount,
        updatedCount,
        skippedCount,
      })
      .where(eq(callSyncsTable.id, syncId));

    return {
      sync_id: syncId,
      status: "completed",
      imported: importedCount,
      updated: updatedCount,
      skipped: skippedCount,
      total_fetched: totalFetched,
      started_at: new Date().toISOString(),
      completed_at: completedAt.toISOString(),
      error: null,
    };
  } catch (err: unknown) {
    const errorMsg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    if (syncRecordCreated) {
      await db
        .update(callSyncsTable)
        .set({
          status: "failed",
          completedAt: new Date(),
          totalFetched,
          importedCount,
          updatedCount,
          skippedCount,
          errorDetails: errorMsg,
        })
        .where(eq(callSyncsTable.id, syncId))
        .catch(() => {});
    }

    if ((err as any)?.statusCode === 409 || (err as any)?.statusCode === 400) {
      throw err;
    }

    return {
      sync_id: syncId,
      status: "failed",
      imported: importedCount,
      updated: updatedCount,
      skipped: skippedCount,
      total_fetched: totalFetched,
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      error: errorMsg,
    };
  }
}
