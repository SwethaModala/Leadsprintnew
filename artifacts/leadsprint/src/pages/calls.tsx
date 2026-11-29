import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Clock,
  FileText,
  Loader2,
  PhoneCall,
  RefreshCw,
  Search,
  User,
  Volume2,
  X,
} from "lucide-react";
import {
  getGetCallQueryKey,
  getGetCallsQueryKey,
  getGetCallSyncStatusQueryKey,
  useGetCall,
  useGetCalls,
  useGetCallSyncStatus,
  useRetryCall,
  useSyncRetellCalls,
} from "@workspace/api-client-react";
import {
  Button, EmptyState, ErrorState, PageHeader, Select, Skeleton,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
  formatDate, statusTone,
} from "@/components/common";
import { ActiveCallsWidget } from "@/components/ActiveCallsWidget";

export default function CallsPage() {
  const [status, setStatus] = useState("all");
  const [direction, setDirection] = useState("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);

  const queryParams: Record<string, any> = { page, limit: 50 };
  if (status !== "all") queryParams.status = status;
  if (direction !== "all") queryParams.direction = direction;
  if (search.trim()) queryParams.search = search.trim();

  const calls = useGetCalls(queryParams);
  const syncStatus = useGetCallSyncStatus();
  const syncCalls = useSyncRetellCalls();
  const call = useGetCall(selected || "", {
    query: { enabled: !!selected, queryKey: getGetCallQueryKey(selected || "") },
  });
  const retryCall = useRetryCall();
  const queryClient = useQueryClient();

  const handleSync = async () => {
    setSyncFeedback(null);
    try {
      const result = await syncCalls.mutateAsync({ data: {} });
      await queryClient.invalidateQueries({ queryKey: getGetCallsQueryKey() });
      await queryClient.invalidateQueries({ queryKey: getGetCallSyncStatusQueryKey() });
      setSyncFeedback(
        `Sync complete: ${result.imported} imported, ${result.updated} updated, ${result.skipped} skipped.`,
      );
    } catch (err: unknown) {
      setSyncFeedback(
        `Sync failed: ${err instanceof Error ? err.message : "Failed to connect to Retell API"}`,
      );
    }
  };

  if (calls.isLoading) {
    return <div className="space-y-3">
      <PageHeader eyebrow="Console" title="Call History" />
      {[1, 2, 3].map((n) => <Skeleton key={n} className="h-10 w-full" />)}
    </div>;
  }
  if (calls.isError) {
    return <div className="space-y-5">
      <PageHeader eyebrow="Console" title="Call History" />
      <ErrorState retry={() => calls.refetch()} />
    </div>;
  }

  const callsList = calls.data || [];

  return <div className="animate-rise-in space-y-6">
    <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <PageHeader eyebrow="Console" title="Call History"
        description="Actual call status, provider outcome, and follow-up details." />
      <div className="flex flex-col items-start gap-1 sm:items-end">
        <Button
          onClick={handleSync}
          disabled={syncCalls.isPending || syncStatus.data?.status === "running"}
          variant="outline"
          className="flex items-center gap-2"
          data-testid="button-sync-calls"
        >
          <RefreshCw size={14} className={syncCalls.isPending || syncStatus.data?.status === "running" ? "animate-spin text-primary" : ""} />
          {syncCalls.isPending || syncStatus.data?.status === "running" ? "Syncing Retell..." : "Sync Retell Calls"}
        </Button>
        {syncStatus.data?.last_synced_at && (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            Last synced: {formatDate(syncStatus.data.last_synced_at)}
          </span>
        )}
      </div>
    </div>

    {syncFeedback && (
      <div
        className={`rounded-md p-3 text-xs border ${
          syncFeedback.startsWith("Sync complete")
            ? "bg-emerald-50 text-emerald-800 border-emerald-200"
            : "bg-red-50 text-red-800 border-red-200"
        }`}
        data-testid="sync-feedback-banner"
      >
        {syncFeedback}
      </div>
    )}

    <ActiveCallsWidget onSelectCall={(id) => setSelected(id)} />
    <div className="flex flex-col gap-3 sm:flex-row">
      <label className="relative max-w-md flex-1">
        <span className="sr-only">Search calls</span>
        <Search size={16} className="absolute left-3 top-3 text-[hsl(var(--muted-foreground))]" />
        <input value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }}
          placeholder="Search lead, phone, or outcome"
          className="w-full rounded-md border border-[hsl(var(--input))] bg-[hsl(var(--background))] py-2.5 pl-10 pr-3 text-sm"
          data-testid="input-search-calls" />
      </label>
      <Select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}
        data-testid="select-call-status">
        <option value="all">All call states</option>
        <option value="completed">Completed</option>
        <option value="in_progress">In progress</option>
        <option value="queued">Queued</option>
        <option value="failed">Failed</option>
        <option value="uncertain">Uncertain</option>
        <option value="policy_blocked">Policy blocked</option>
      </Select>
      <Select value={direction} onChange={(event) => { setDirection(event.target.value); setPage(1); }}
        data-testid="select-call-direction">
        <option value="all">All directions</option>
        <option value="inbound">Inbound</option>
        <option value="outbound">Outbound</option>
      </Select>
    </div>
    {!callsList.length ? (
      <EmptyState icon={PhoneCall} title="No calls found"
        description="Calls from consented leads or Retell synchronisation will appear here." />
    ) : (
      <>
        <Table>
          <TableHeader><TableRow>
            <TableHead>Lead &amp; contact</TableHead>
            <TableHead>Direction</TableHead>
            <TableHead>Provider</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Duration &amp; Cost</TableHead>
            <TableHead>Outcome &amp; Sentiment</TableHead>
            <TableHead />
          </TableRow></TableHeader>
          <TableBody>{callsList.map((item) => <TableRow key={item.id} data-testid={`row-call-${item.id}`}>
            <TableCell>
              <button onClick={() => setSelected(item.id)}
                className="font-semibold text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))]"
                data-testid={`button-open-call-${item.id}`}>{item.lead_name}</button>
              <p className="text-xs text-[hsl(var(--muted-foreground))]">{item.phone} · {formatDate(item.started_at)}</p>
            </TableCell>
            <TableCell>
              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                item.direction === "inbound"
                  ? "bg-blue-50 text-blue-700 border border-blue-200"
                  : "bg-slate-50 text-slate-700 border border-slate-200"
              }`}>
                {item.direction ?? "outbound"}
              </span>
            </TableCell>
            <TableCell>{item.provider || "—"}</TableCell>
            <TableCell><span className={`rounded-full border px-2 py-0.5 text-xs ${statusTone(item.status)}`}>
              {item.status.replaceAll("_", " ")}
            </span></TableCell>
            <TableCell>
              <span className="tabular-nums font-medium">{item.duration_seconds == null ? "—" : `${item.duration_seconds}s`}</span>
              {item.cost_cents != null && (
                <span className="block text-xs text-[hsl(var(--muted-foreground))]">
                  ${(item.cost_cents / 100).toFixed(2)}
                </span>
              )}
            </TableCell>
            <TableCell>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-xs text-[hsl(var(--foreground))]">{item.outcome || item.summary || "Awaiting provider update"}</span>
                {item.sentiment && (
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold border ${
                    item.sentiment.toLowerCase() === "positive"
                      ? "bg-emerald-500/10 text-emerald-600 border-emerald-500/20"
                      : item.sentiment.toLowerCase() === "negative"
                        ? "bg-rose-500/10 text-rose-600 border-rose-500/20"
                        : "bg-sky-500/10 text-sky-600 border-sky-500/20"
                  }`} data-testid={`badge-sentiment-${item.id}`}>
                    {item.sentiment}
                  </span>
                )}
              </div>
              {item.disconnection_reason && item.status === "failed" && (
                <span className="block text-[11px] text-[hsl(var(--destructive))]">
                  {item.disconnection_reason.replaceAll("_", " ")}
                </span>
              )}
            </TableCell>
            <TableCell><button onClick={() => setSelected(item.id)}
              className="inline-flex items-center gap-1 text-sm text-[hsl(var(--primary))]"
              data-testid={`button-view-call-${item.id}`}>
              <FileText size={14} /> Details
            </button></TableCell>
          </TableRow>)}</TableBody>
        </Table>

        <div className="flex items-center justify-between pt-2">
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            Showing page {page} ({callsList.length} calls)
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              data-testid="button-prev-page"
            >
              <ArrowLeft size={14} className="mr-1" /> Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={callsList.length < 50}
              onClick={() => setPage((p) => p + 1)}
              data-testid="button-next-page"
            >
              Next <ArrowRight size={14} className="ml-1" />
            </Button>
          </div>
        </div>
      </>
    )}
    {selected && <div role="presentation"
      className="fixed inset-0 z-50 flex justify-end bg-[hsl(var(--foreground))/0.25]"
      onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}
      onKeyDown={(event) => { if (event.key === "Escape") setSelected(null); }}>
      <section role="dialog" aria-modal="true" aria-label="Call details"
        className="h-full w-full max-w-[560px] overflow-y-auto border-l border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6">
        <div className="flex justify-between gap-4">
          <div><h2 className="text-xl font-bold">{call.data?.lead_name || "Call details"}</h2>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">ID: {selected}</p></div>
          <button onClick={() => setSelected(null)} aria-label="Close call details"
            data-testid="button-close-call"><X size={20} /></button>
        </div>
        {call.isLoading ? <Skeleton className="mt-6 h-32 w-full" /> :
          call.isError || !call.data ? <div className="mt-6"><ErrorState retry={() => call.refetch()} /></div> :
          <div className="mt-6 space-y-5 text-sm">
            <dl className="grid grid-cols-2 gap-4 rounded-lg border border-[hsl(var(--border))] p-4">
              <div><dt className="text-[hsl(var(--muted-foreground))]">Status</dt><dd className="font-semibold">{call.data.status.replaceAll("_", " ")}</dd></div>
              <div><dt className="text-[hsl(var(--muted-foreground))]">Provider</dt><dd>{call.data.provider || "—"}</dd></div>
              <div><dt className="text-[hsl(var(--muted-foreground))]">Started</dt><dd>{formatDate(call.data.started_at)}</dd></div>
              <div>
                <dt className="text-[hsl(var(--muted-foreground))]">Duration &amp; Cost</dt>
                <dd className="font-semibold">
                  {call.data.duration_seconds == null ? "—" : `${call.data.duration_seconds}s`}
                  {call.data.cost_cents != null && ` ($${(call.data.cost_cents / 100).toFixed(2)})`}
                </dd>
              </div>
              <div><dt className="text-[hsl(var(--muted-foreground))]">Sentiment</dt><dd className="font-semibold capitalize">{call.data.sentiment || "—"}</dd></div>
              <div><dt className="text-[hsl(var(--muted-foreground))]">Success State</dt><dd>{call.data.call_successful != null ? (call.data.call_successful ? "Successful" : "Incomplete") : "—"}</dd></div>
              <div><dt className="text-[hsl(var(--muted-foreground))]">Disconnection</dt><dd className="text-xs">{call.data.disconnection_reason ? call.data.disconnection_reason.replaceAll("_", " ") : "—"}</dd></div>
              <div><dt className="text-[hsl(var(--muted-foreground))]">Transfer / Appt</dt><dd>{call.data.booked ? "Booked" : call.data.transferred ? "Transferred" : "None"}</dd></div>
            </dl>

            {/* Audio Recording Playback */}
            <div className="space-y-2 rounded-lg border border-[hsl(var(--border))] p-4 bg-[hsl(var(--card))]" data-testid="section-call-recording">
              <div className="flex items-center justify-between">
                <h3 className="font-semibold text-xs uppercase tracking-wider text-[hsl(var(--muted-foreground))] flex items-center gap-1.5">
                  <Volume2 size={14} className="text-[hsl(var(--primary))]" />
                  Call Audio Recording
                </h3>
                {call.data.recording_url && (
                  <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
                    Verified
                  </span>
                )}
              </div>
              {call.data.recording_url || call.data.has_recording ? (
                <div className="mt-2">
                  <audio
                    controls
                    preload="metadata"
                    src={call.data.recording_url ?? `/api/calls/${call.data.id}/recording`}
                    className="w-full h-10 rounded-md"
                    data-testid="audio-recording-player"
                  />
                  <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1">
                    Authenticated audio playback streamed directly from secure workspace storage.
                  </p>
                </div>
              ) : (
                <p className="text-xs text-[hsl(var(--muted-foreground))] mt-1" data-testid="recording-unavailable">
                  No recording audio available for this call.
                </p>
              )}
            </div>

            {/* Conversation Transcript */}
            <div className="space-y-3 rounded-lg border border-[hsl(var(--border))] p-4 bg-[hsl(var(--card))]" data-testid="section-call-transcript">
              <div className="flex items-center justify-between">
                <h3 className="font-semibold text-xs uppercase tracking-wider text-[hsl(var(--muted-foreground))] flex items-center gap-1.5">
                  <FileText size={14} className="text-[hsl(var(--primary))]" />
                  Conversation Transcript
                </h3>
                {call.data.transcript_json?.length ? (
                  <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                    {call.data.transcript_json.length} turns recorded
                  </span>
                ) : null}
              </div>

              {call.data.transcript_json && Array.isArray(call.data.transcript_json) && call.data.transcript_json.length > 0 ? (
                <div className="space-y-3 max-h-[350px] overflow-y-auto pr-1" data-testid="container-transcript-turns">
                  {call.data.transcript_json.map((turn, idx) => {
                    const isAgent = turn.role === "agent" || turn.role === "ai" || turn.role === "operator";
                    return (
                      <div
                        key={idx}
                        className={`flex gap-2.5 ${isAgent ? "justify-end" : "justify-start"}`}
                        data-testid={`transcript-turn-${turn.role ?? "speaker"}`}
                      >
                        {!isAgent && (
                          <div className="flex-shrink-0 h-6 w-6 rounded-full bg-blue-500/15 text-blue-600 flex items-center justify-center">
                            <User size={13} />
                          </div>
                        )}
                        <div
                          className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-xs ${
                            isAgent
                              ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] rounded-tr-sm"
                              : "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))] rounded-tl-sm border border-[hsl(var(--border))/0.6]"
                          }`}
                        >
                          <p className="font-semibold text-[10px] opacity-75 mb-0.5">
                            {isAgent ? "AI Assistant (Agent)" : call.data?.lead_name || "Caller"}
                          </p>
                          <p className="leading-relaxed whitespace-pre-wrap">{String(turn.content ?? "")}</p>
                        </div>
                        {isAgent && (
                          <div className="flex-shrink-0 h-6 w-6 rounded-full bg-[hsl(var(--primary))/0.15] text-[hsl(var(--primary))] flex items-center justify-center">
                            <Bot size={13} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : call.data.transcript ? (
                <div className="rounded-md bg-[hsl(var(--muted))] p-3 text-xs leading-relaxed whitespace-pre-wrap font-sans max-h-[350px] overflow-y-auto" data-testid="container-plaintext-transcript">
                  {call.data.transcript}
                </div>
              ) : (
                <p className="text-xs text-[hsl(var(--muted-foreground))]" data-testid="transcript-unavailable">
                  No conversation transcript recorded for this call yet.
                </p>
              )}
            </div>

            {/* Structured Summary & Outcome */}
            <div>
              <h3 className="font-semibold">Outcome</h3>
              <p className="mt-1 whitespace-pre-wrap" data-testid="call-outcome-text">{call.data.outcome || "Awaiting provider update"}</p>
            </div>
            <div>
              <h3 className="font-semibold">Summary</h3>
              <p className="mt-1 whitespace-pre-wrap" data-testid="call-summary-text">{call.data.summary || "No summary received yet."}</p>
            </div>

            {/* Custom Analysis Data if present */}
            {call.data.custom_analysis && Object.keys(call.data.custom_analysis).length > 0 && (
              <div className="space-y-2 rounded-lg border border-[hsl(var(--border))] p-4 bg-[hsl(var(--card))]" data-testid="section-custom-analysis">
                <h3 className="font-semibold text-xs uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                  Custom Analysis Data
                </h3>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  {Object.entries(call.data.custom_analysis).map(([key, val]) => (
                    <div key={key} className="rounded border border-[hsl(var(--border))] p-2 bg-[hsl(var(--background))]">
                      <span className="text-[hsl(var(--muted-foreground))] block font-medium capitalize">{key.replaceAll("_", " ")}</span>
                      <span className="font-semibold text-[hsl(var(--foreground))]">{String(val ?? "—")}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {call.data.error_state && <p className="text-[hsl(var(--destructive))]">{call.data.error_state}</p>}
            {call.data.status === "uncertain" && <p className="rounded-md border border-[hsl(var(--border))] p-3">
              Retell may have accepted this request. Check the provider call log and reconcile the outcome before another call.
            </p>}
            {(call.data.status === "failed" || (call.data.status === "policy_blocked" && call.data.error_state === "quiet_hours")) && <Button
              variant="primary" disabled={retryCall.isPending}
              onClick={() => retryCall.mutate({ id: call.data!.id }, { onSettled: () => {
                queryClient.invalidateQueries({ queryKey: getGetCallsQueryKey() });
                queryClient.invalidateQueries({ queryKey: getGetCallQueryKey(call.data!.id) });
              } })}>
              {retryCall.isPending ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
              Retry call
            </Button>}
            {retryCall.isError && <p role="alert" className="text-[hsl(var(--destructive))]">
              Retry could not be started. Review the call state and provider before trying again.
            </p>}
          </div>}
      </section>
    </div>}
  </div>;
}
