"use server";

import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db/client";
import { serviceRequestDocument, serviceRequestEvent, workbenchConversation } from "@/lib/db/schema";
import { recordAudit } from "@/lib/audit";
import { canWorkOnRequest, getSessionUser } from "@/lib/server-user";
import { roleOf } from "@/lib/access";
import {
  WorkbenchError,
  wbAttach,
  wbDecide,
  wbDownload,
  wbGet,
  wbProviders,
  wbRunTool,
  wbStart,
  wbUserEdits,
  wbRestore,
  wbSheetAction,
  wbNewThread,
  wbSetInstructions,
  wbPatch,
  wbSetLimits,
  wbFileContext,
  wbOpenThread,
  wbFeedback,
  wbListByDocument,
  wbRemoveFile,
  wbStartWorkingBook,
  wbSearch,
  type WbSearchHit,
  type WbBatch,
  type WbConversation,
  type WbConflict,
  type WbFirstLook,
  type WbProvider,
} from "@/lib/litchai/workbench";
import { ensureRelayed, requestContext, requestLinkedDocIds, workbenchAccess } from "./server";
import { unreadableFile } from "@/lib/ai-words";
import { reportError } from "@/lib/report-error";

type Res<T = object> = ({ ok: true; message?: string } & T) | { ok: false; error: string };

const DENIED = { ok: false as const, error: "You do not have access to this workbench." };
const id = z.string().regex(/^wb-[0-9a-f]{6,32}$/);
const uuid = z.string().uuid();

function fail(e: unknown, fallback = "That did not work. Try again."): { ok: false; error: string } {
  if (e instanceof WorkbenchError) return { ok: false, error: unreadableFile(e.message) ?? e.message };
  if (e instanceof Error && /is not set — cannot reach LitchAI/.test(e.message)) {
    return { ok: false, error: "The analysis server is not connected yet." };
  }
  if (e instanceof Error && /fetch failed|ECONNREFUSED|ENOTFOUND|timed out/i.test(e.message)) {
    return { ok: false, error: "The analysis server did not answer. Try again in a minute." };
  }
  reportError("[workbench]", e);
  return { ok: false, error: e instanceof Error && e.message.length < 160 ? e.message : fallback };
}

async function guard(conversationId: string) {
  if (!id.safeParse(conversationId).success) return null;
  const a = await workbenchAccess(conversationId);
  return a.ok ? a : null;
}

async function touch(conversationId: string) {
  await db.update(workbenchConversation).set({ updatedAt: new Date() }).where(eq(workbenchConversation.id, conversationId));
}

// --- start --------------------------------------------------------------------------
const startSchema = z.object({
  requestId: uuid.nullable(),
  fileIds: z.array(uuid).max(12).default([]),
  blank: z.string().trim().min(1).max(80).nullable().default(null),
});

/**
 * Open a workbench conversation on a request's files (or a blank workbook).
 * Files not yet on the analysis server are relayed first (encrypted here).
 * The client's AI mode decides cloud-masked or local-only for the whole thread.
 */
export async function startWorkbenchAction(input: z.input<typeof startSchema>): Promise<Res<{ id: string }>> {
  const u = await getSessionUser();
  if (!u || u.banned) return DENIED;
  const parsed = startSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose at least one file, or name a blank workbook." };
  const { requestId, fileIds, blank } = parsed.data;
  if (!fileIds.length && !blank) return { ok: false, error: "Choose at least one file, or name a blank workbook." };
  if (requestId ? !(await canWorkOnRequest(requestId)) : roleOf(u) !== "admin") return DENIED;

  try {
    const ctx = requestId ? await requestContext(requestId) : null;
    if (requestId && !ctx) return { ok: false, error: "This request no longer exists." };
    const clientId = ctx?.req.clientId ?? null;
    const documentIds: number[] = [];
    for (const f of fileIds) documentIds.push(await ensureRelayed(f, requestId!, clientId!));
    const clientName = ctx?.c?.company || ctx?.c?.name || "Client";
    const title = ctx ? `${ctx.req.number} · ${clientName}` : blank || "New workbook";
    const res = await wbStart({
      client_id: clientId,
      document_ids: documentIds,
      ai_mode: ctx?.c?.aiMode === "local_only" ? "local_only" : "cloud_masked",
      client_name: clientName,
      title,
      blank_workbook: blank,
    });
    await db.insert(workbenchConversation).values({
      id: res.conversation.id,
      requestId,
      clientId,
      title,
      createdBy: u.id,
    });
    await recordAudit({
      action: "workbench.opened",
      entity: requestId ? "request" : "workbench",
      entityId: requestId ?? res.conversation.id,
      meta: { conversation: res.conversation.id, files: fileIds.length, blank: Boolean(blank), aiMode: res.conversation.ai_mode },
    });
    return { ok: true, id: res.conversation.id };
  } catch (e) {
    if (e instanceof WorkbenchError && e.status === 409) {
      return { ok: false, error: `${e.message} Wait for the file to finish reading, or choose a spreadsheet.` };
    }
    return fail(e, "The workbench could not open those files.");
  }
}

// --- reads --------------------------------------------------------------------------
export async function getConversationAction(conversationId: string): Promise<Res<{ conversation: WbConversation }>> {
  if (!(await guard(conversationId))) return DENIED;
  try {
    return { ok: true, conversation: (await wbGet(conversationId)).conversation };
  } catch (e) {
    return fail(e);
  }
}

// --- standing instructions (A7) ------------------------------------------------------
export async function setInstructionsAction(conversationId: string, text: string): Promise<Res<{ conversation: WbConversation }>> {
  if (!(await guard(conversationId))) return DENIED;
  const t = z.string().max(1500).safeParse(text);
  if (!t.success) return { ok: false, error: "Keep the instructions under 1,500 characters." };
  try {
    const res = await wbSetInstructions(conversationId, t.data);
    await touch(conversationId);
    return { ok: true, message: t.data.trim() ? "Instructions saved. Sage uses them in every answer." : "Instructions cleared.", conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

/** The model Sage uses first in this workbench ("" = the firm's default chain). */
export async function setModelAction(conversationId: string, model: string): Promise<Res<{ conversation: WbConversation }>> {
  if (!(await guard(conversationId))) return DENIED;
  const m = z.string().max(80).regex(/^[a-z0-9:._-]*$/).safeParse(model);
  if (!m.success) return { ok: false, error: "Pick a model from the list." };
  try {
    const res = await wbPatch(conversationId, { model: m.data });
    return { ok: true, conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

/** v8: accept formatting-only proposals by itself (figures and formulas always wait). */
export async function setAutoFormatAction(conversationId: string, on: boolean): Promise<Res<{ conversation: WbConversation }>> {
  if (!(await guard(conversationId))) return DENIED;
  try {
    const res = await wbPatch(conversationId, { auto_format: Boolean(on) });
    await recordAudit({ action: "workbench.auto_format", entity: "workbench", entityId: conversationId, meta: { on: Boolean(on) } });
    return { ok: true, conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

// --- chats in a workbench (D1) and feedback (A1) ------------------------------------
export async function newThreadAction(conversationId: string): Promise<Res<{ conversation: WbConversation }>> {
  if (!(await guard(conversationId))) return DENIED;
  try {
    return { ok: true, conversation: (await wbNewThread(conversationId)).conversation };
  } catch (e) {
    return fail(e);
  }
}

export async function openThreadAction(conversationId: string, threadId: string): Promise<Res<{ conversation: WbConversation }>> {
  if (!(await guard(conversationId)) || !/^t-[a-f0-9]{8}$/.test(threadId)) return DENIED;
  try {
    return { ok: true, conversation: (await wbOpenThread(conversationId, threadId)).conversation };
  } catch (e) {
    return fail(e);
  }
}

const feedbackSchema = z.object({
  conversationId: id,
  index: z.number().int().min(0).max(10000),
  vote: z.enum(["good", "bad"]).nullable(),
  note: z.string().max(1000).optional(),
});

/** Good / Bad on one Sage answer, stored with the route, tools and model (H1). */
export async function feedbackAction(input: z.input<typeof feedbackSchema>): Promise<Res<{ conversation: WbConversation }>> {
  const parsed = feedbackSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That vote is not valid." };
  const d = parsed.data;
  if (!(await guard(d.conversationId))) return DENIED;
  const u = await getSessionUser();
  try {
    const res = await wbFeedback(d.conversationId, d.index, { vote: d.vote, note: d.note, author: (u?.name || u?.email || "a team member").slice(0, 80) });
    return { ok: true, conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

const FILE_ROLES = ["trial_balance", "bank_statement", "ledger", "invoices", "payroll", "asset_register", "sales_report", "register", "document", "books", "other"] as const;

/** The person's label and note for one file in the workbench (job context for Sage). */
export async function setFileContextAction(conversationId: string, workbookId: string, input: { role?: string; note?: string }): Promise<Res<{ conversation: WbConversation }>> {
  if (!(await guard(conversationId))) return DENIED;
  const p = z
    .object({ role: z.enum(FILE_ROLES).or(z.literal("")).optional(), note: z.string().max(300).optional() })
    .safeParse(input);
  if (!p.success || !/^[\w.-]{1,80}$/.test(workbookId)) return { ok: false, error: "That label or note is not valid." };
  try {
    const res = await wbFileContext(conversationId, workbookId, p.data);
    return { ok: true, conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

/** Admins only: the daily DeepSeek spending cap in USD (0 = DeepSeek off for the day). */
export async function setAiCapAction(usd: number): Promise<Res<{ budget: NonNullable<WbProvider["budget"]> }>> {
  const u = await getSessionUser();
  if (!u || u.banned || roleOf(u) !== "admin") return { ok: false, error: "Only an admin can change the cap." };
  const v = z.number().min(0).max(1000).safeParse(usd);
  if (!v.success) return { ok: false, error: "Give an amount from $0 to $1,000." };
  try {
    const res = await wbSetLimits(Math.round(v.data * 100) / 100);
    await recordAudit({ action: "ai.cap.update", entity: "ai_setting", entityId: "deepseek_daily_usd", actorId: u.id, actorName: u.name ?? u.email, meta: { usd: v.data } });
    return { ok: true, budget: res.budget };
  } catch (e) {
    return fail(e);
  }
}

export async function providersAction(probe = false): Promise<Res<{ chain: WbProvider[] }>> {
  const u = await getSessionUser();
  if (!u || u.banned || !["admin", "staff"].includes(roleOf(u))) return DENIED;
  try {
    return { ok: true, chain: (await wbProviders(probe)).chain };
  } catch (e) {
    return fail(e);
  }
}

// --- proposals ----------------------------------------------------------------------
const decideSchema = z.object({
  conversationId: id,
  batchId: z.string().min(1).max(64),
  action: z.enum(["accept", "reject", "undo"]),
  edits: z.record(z.string(), z.object({ new_value: z.unknown().optional(), new_formula: z.string().max(2000).optional() })).optional(),
});

export async function decideBatchAction(input: z.infer<typeof decideSchema>): Promise<Res<{ batch: WbBatch; conversation: WbConversation }>> {
  const parsed = decideSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That change is not valid." };
  const d = parsed.data;
  const a = await guard(d.conversationId);
  if (!a) return DENIED;
  try {
    const edits = d.edits ? Object.fromEntries(Object.entries(d.edits).map(([k, v]) => [Number(k), v])) : undefined;
    const res = await wbDecide(d.conversationId, d.batchId, d.action, edits);
    await touch(d.conversationId);
    if (d.action !== "reject") {
      await recordAudit({
        action: `workbench.batch_${d.action}`,
        entity: a.row.requestId ? "request" : "workbench",
        entityId: a.row.requestId ?? d.conversationId,
        meta: { conversation: d.conversationId, batch: d.batchId, title: res.batch.title, status: res.batch.status, gate: res.batch.gate?.status ?? null, edited: Boolean(edits) },
      });
    }
    const msg =
      res.batch.status === "blocked"
        ? res.batch.gate?.status === "conflict"
          ? "Not applied: those cells changed since Sage proposed this. Ask again for a fresh proposal."
          : "Not applied: the recompute found formula errors. The previous version is kept."
        : d.action === "accept" ? "Accepted. A new version was saved."
        : d.action === "undo" ? "Undone. The change was reversed as a new version."
        : "Rejected. Nothing changed in the file.";
    return { ok: true, message: msg, batch: res.batch, conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

// --- a person's own edits (E2) -------------------------------------------------------
const editSchema = z.object({
  conversationId: id,
  workbookId: z.string().min(1).max(120),
  edits: z
    .array(
      z.object({
        sheet: z.string().min(1).max(120),
        cell: z.string().regex(/^\$?[A-Za-z]{1,3}\$?\d{1,7}$/),
        value: z.union([z.string().max(32000), z.number().finite(), z.boolean(), z.null()]).optional(),
        formula: z.string().max(8000).optional(),
        clear: z.boolean().optional(),
        number_format: z.string().max(64).optional(),
        // S5 formatting; the engine checks the same rules.
        style: z
          .object({
            b: z.boolean(),
            i: z.boolean(),
            u: z.boolean(),
            fc: z.string().regex(/^[0-9A-Fa-f]{6}$/).nullable(),
            bg: z.string().regex(/^[0-9A-Fa-f]{6}$/).nullable(),
            ha: z.enum(["left", "center", "right"]).nullable(),
            wrap: z.boolean(),
            bt: z.boolean(),
            bb: z.boolean(),
            bl: z.boolean(),
            br: z.boolean(),
          })
          .partial()
          .strict()
          .optional(),
        expect: z
          .object({ v: z.union([z.string().max(32000), z.number(), z.boolean(), z.null()]), f: z.string().max(8000).nullable() })
          .optional(),
      }),
    )
    .min(1)
    .max(5000),
  /** R6: edits that were kept offline: refuse cells that changed on the server since. */
  checkConflicts: z.boolean().optional(),
});

/** Typed values, formulas, formats and clears. Admin, or staff assigned to the request. */
export async function saveEditsAction(
  input: z.input<typeof editSchema>,
): Promise<Res<{ batch: WbBatch; conversation: WbConversation }> & { conflicts?: WbConflict[] }> {
  const parsed = editSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That edit is not valid." };
  const d = parsed.data;
  const a = await guard(d.conversationId);
  if (!a) return DENIED;
  const u = await getSessionUser();
  const author = (u?.name || u?.email || "a team member").slice(0, 80);
  try {
    let res: Awaited<ReturnType<typeof wbUserEdits>>;
    try {
      res = await wbUserEdits(d.conversationId, d.workbookId, author, d.edits, d.checkConflicts ?? false);
    } catch (e) {
      const conflicts = e instanceof WorkbenchError && e.status === 409 && e.detail && typeof e.detail === "object" ? (e.detail as { conflicts?: WbConflict[] }).conflicts : undefined;
      if (conflicts?.length) return { ok: false, error: "Some cells changed while you were offline.", conflicts };
      throw e;
    }
    await touch(d.conversationId);
    await recordAudit({
      action: "workbench.edited",
      entity: a.row.requestId ? "request" : "workbench",
      entityId: a.row.requestId ?? d.conversationId,
      meta: { conversation: d.conversationId, batch: res.batch.id, cells: d.edits.length, status: res.batch.status, gate: res.batch.gate?.status ?? null },
    });
    if (res.batch.status === "blocked") {
      return { ok: false, error: "Not saved: the recompute found a formula error. Check the formula and try again." };
    }
    return { ok: true, message: d.edits.length === 1 ? "Saved." : `Saved ${d.edits.length} cells.`, batch: res.batch, conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

// --- sheet tabs (S2) ------------------------------------------------------------------
const sheetActionSchema = z.object({
  conversationId: id,
  workbookId: z.string().min(1).max(120),
  sheet: z.string().min(1).max(120),
  action: z.enum(["rename", "move", "copy", "delete", "color", "hide", "unhide", "insert_rows", "delete_rows", "insert_cols", "delete_cols", "merge", "unmerge"]),
  name: z.string().trim().min(1).max(31).optional(),
  index: z.number().int().min(0).max(500).optional(),
  color: z.string().regex(/^([0-9A-Fa-f]{6})?$/).optional(),
  // S3: first row / column (1-based) and how many.
  at: z.number().int().min(1).max(1_048_576).optional(),
  count: z.number().int().min(1).max(1000).optional(),
  // S5: a range such as "A1:D1" to merge or unmerge.
  range: z.string().regex(/^[A-Za-z]{1,3}[0-9]{1,7}:[A-Za-z]{1,3}[0-9]{1,7}$/).optional(),
});
const SHEET_DONE: Record<string, string> = {
  rename: "Renamed.",
  move: "Moved.",
  copy: "Duplicated.",
  delete: "Deleted.",
  color: "Tab colour changed.",
  hide: "Hidden.",
  unhide: "Shown.",
  insert_rows: "Rows inserted.",
  delete_rows: "Rows deleted.",
  insert_cols: "Columns inserted.",
  delete_cols: "Columns deleted.",
  merge: "Cells merged.",
  unmerge: "Cells unmerged.",
};

/** Rename, move, duplicate, colour, hide or delete a sheet. Saved as a version; Undo reverses it. */
export async function sheetActionAction(
  input: z.input<typeof sheetActionSchema>,
): Promise<Res<{ batch: WbBatch; conversation: WbConversation; name: string }>> {
  const parsed = sheetActionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That sheet change is not valid." };
  const d = parsed.data;
  const a = await guard(d.conversationId);
  if (!a) return DENIED;
  const u = await getSessionUser();
  const author = (u?.name || u?.email || "a team member").slice(0, 80);
  try {
    const res = await wbSheetAction(d.conversationId, d.workbookId, d.sheet, { action: d.action, name: d.name, index: d.index, color: d.color, at: d.at, count: d.count, range: d.range, author });
    await touch(d.conversationId);
    await recordAudit({
      action: "workbench.sheet_" + d.action,
      entity: a.row.requestId ? "request" : "workbench",
      entityId: a.row.requestId ?? d.conversationId,
      meta: { conversation: d.conversationId, workbook: d.workbookId, sheet: d.sheet, batch: res.batch.id },
    });
    const op = res.batch.ops[0] as { meta?: { to?: string } } | undefined;
    const name = d.action === "rename" || d.action === "copy" ? (op?.meta?.to ?? d.sheet) : d.sheet;
    return { ok: true, message: SHEET_DONE[d.action], batch: res.batch, conversation: res.conversation, name };
  } catch (e) {
    return fail(e);
  }
}

// --- version history (R4) -------------------------------------------------------------
const restoreSchema = z.object({ conversationId: id, workbookId: z.string().min(1).max(120), version: z.number().int().min(1).max(100000) });

/** Bring back an earlier version as a new version. It is in the history and can be undone. */
export async function restoreVersionAction(input: z.input<typeof restoreSchema>): Promise<Res<{ batch: WbBatch; conversation: WbConversation }>> {
  const parsed = restoreSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose a version to restore." };
  const d = parsed.data;
  const a = await guard(d.conversationId);
  if (!a) return DENIED;
  const u = await getSessionUser();
  const author = (u?.name || u?.email || "a team member").slice(0, 80);
  try {
    const res = await wbRestore(d.conversationId, d.workbookId, d.version, author);
    await touch(d.conversationId);
    await recordAudit({
      action: "workbench.restored",
      entity: a.row.requestId ? "request" : "workbench",
      entityId: a.row.requestId ?? d.conversationId,
      meta: { conversation: d.conversationId, workbook: d.workbookId, version: d.version, batch: res.batch.id, status: res.batch.status },
    });
    if (res.batch.status === "blocked") return { ok: false, error: "Not restored: the recompute found a formula error in that version." };
    return { ok: true, message: `Version ${d.version} restored as a new version. Undo brings back the one before.`, batch: res.batch, conversation: res.conversation };
  } catch (e) {
    return fail(e);
  }
}

// --- direct tools (chips, new sheet / workbook, chart re-proposals) ----------------
const TOOLS = ["flag_anomalies", "reconcile", "categorise_rows", "build_statement", "clean_values", "create_sheet", "create_workbook", "add_chart", "pivot", "profile_workbook", "copy_to_working_book"] as const;
const toolSchema = z.object({
  conversationId: id,
  tool: z.enum(TOOLS),
  args: z.record(z.string(), z.unknown()).default({}),
});

export async function runToolAction(input: z.input<typeof toolSchema>): Promise<Res<{ summary: string; batch: WbBatch | null; data: Record<string, unknown>; chartPreview: Record<string, unknown> | null }>> {
  const parsed = toolSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That action is not available here." };
  const d = parsed.data;
  if (!(await guard(d.conversationId))) return DENIED;
  try {
    const out = await wbRunTool(d.conversationId, d.tool, d.args);
    await touch(d.conversationId);
    return { ok: true, summary: out.summary, batch: out.batch, data: out.data, chartPreview: out.chart_preview ?? null };
  } catch (e) {
    return fail(e);
  }
}

// --- attach ------------------------------------------------------------------------
export async function attachFilesAction(conversationId: string, fileIds: string[]): Promise<Res<{ conversation: WbConversation; firstLook: WbFirstLook }>> {
  const a = await guard(conversationId);
  if (!a) return DENIED;
  const files = z.array(uuid).min(1).max(12).safeParse(fileIds);
  if (!files.success) return { ok: false, error: "Choose a file to add." };
  if (!a.row.requestId || !a.row.clientId) return { ok: false, error: "This workbench is not linked to a request, so there are no request files to add." };
  try {
    const docs: number[] = [];
    for (const f of files.data) docs.push(await ensureRelayed(f, a.row.requestId, a.row.clientId));
    const res = await wbAttach(conversationId, docs);
    await touch(conversationId);
    return { ok: true, message: "Added. Sage has read the new file.", conversation: res.conversation, firstLook: res.first_look };
  } catch (e) {
    if (e instanceof WorkbenchError && e.status === 409) {
      return { ok: false, error: `${e.message} Try again when it shows Ready.` };
    }
    return fail(e);
  }
}

/** Attach a document uploaded here once the pipeline has read it (PDFs, screenshots).
 *  The engine refuses a document of another client. 409 = still being read. */
export async function attachDocumentAction(conversationId: string, documentId: number, group?: string | null): Promise<Res<{ conversation: WbConversation; firstLook: WbFirstLook; waiting: boolean }>> {
  if (!(await guard(conversationId)) || !Number.isInteger(documentId) || documentId < 1) return DENIED;
  try {
    const res = await wbAttach(conversationId, [documentId], typeof group === "string" ? group.slice(0, 120) : null);
    await touch(conversationId);
    return { ok: true, conversation: res.conversation, firstLook: res.first_look, waiting: false };
  } catch (e) {
    if (e instanceof WorkbenchError && e.status === 409) return { ok: false, error: "waiting" };
    return fail(e);
  }
}

// --- final actions (all through the recompute gate) ------------------------------
const deliverSchema = z.object({
  conversationId: id,
  workbookId: z.string().min(1).max(64),
  mode: z.enum(["draft", "review", "final"]),
  fileName: z.string().trim().min(1).max(120),
  note: z.string().trim().max(2000).optional(),
});

/**
 * Save the gated workbook to the request: as a draft (kept), sent for client
 * review (opens the next review round), or as the final deliverable. The file
 * is the copy that just passed the recompute gate.
 */
export async function deliverAction(input: z.infer<typeof deliverSchema>): Promise<Res<{ gate: string }>> {
  const parsed = deliverSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Give the file a name." };
  const d = parsed.data;
  const a = await guard(d.conversationId);
  if (!a) return DENIED;
  if (!a.row.requestId) return { ok: false, error: "This workbench is not linked to a request. Download the file instead." };
  const requestId = a.row.requestId;
  try {
    const { bytes, gate } = await wbDownload(d.conversationId, d.workbookId, { verified: true });
    const { uploadPrivateObject, r2PrivateConfigured } = await import("@/lib/r2");
    if (!r2PrivateConfigured) return { ok: false, error: "File storage is not configured." };
    const safe = d.fileName.replace(/[^\w.\- ]+/g, "_").replace(/\.xlsx$/i, "") + ".xlsx";
    const key = `requests/${requestId}/workbench/${Date.now()}-${safe}`;
    const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    await uploadPrivateObject(key, bytes, mime);
    const { recordStagedDeliverableAction, sendDraftForReviewAction } = await import("@/app/admin/requests/work-actions");
    const rec = await recordStagedDeliverableAction({
      requestId, fileName: safe, contentType: mime, sizeBytes: bytes.length, r2Key: key,
      stage: d.mode === "final" ? "final" : "draft",
    });
    if (!rec.ok) return rec;
    let message = rec.message ?? "Saved to the request.";
    if (d.mode === "review") {
      const [doc] = await db.select({ id: serviceRequestDocument.id }).from(serviceRequestDocument).where(eq(serviceRequestDocument.r2Key, key)).limit(1);
      const sent = doc ? await sendDraftForReviewAction(requestId, doc.id) : { ok: false as const, error: "The draft was saved but could not be sent." };
      if (!sent.ok) return sent;
      message = sent.message ?? "Sent for client review.";
    }
    if (d.note && d.mode !== "draft") {
      await db.insert(serviceRequestEvent).values({
        requestId, type: "note", message: d.note, visibility: "client",
        actorRole: roleOf(a.user) === "admin" ? "admin" : "staff", actorName: a.user.name || a.user.email,
      });
    }
    await recordAudit({
      action: `workbench.deliver_${d.mode}`, entity: "request", entityId: requestId,
      meta: { conversation: d.conversationId, workbook: d.workbookId, fileName: safe, gate: gate.status, formulas: gate.formulas },
    });
    await touch(d.conversationId);
    return {
      ok: true,
      gate: gate.status,
      message: gate.status === "unverified" ? `${message} The recompute could not run, so the file is marked unverified.` : message,
    };
  } catch (e) {
    return fail(e, "The file was not saved.");
  }
}

// --- open an analyzed engine document in a new workbench ----------------------------
/**
 * "Open in workbench" from an Analysis result. The client, request and AI mode
 * come from the server, never from the browser.
 */
export async function openDocumentInWorkbenchAction(engineDocId: number): Promise<Res<{ id: string }>> {
  const u = await getSessionUser();
  if (!u || u.banned || roleOf(u) !== "admin") return DENIED;
  if (!Number.isInteger(engineDocId) || engineDocId <= 0) return { ok: false, error: "Unknown file." };
  try {
    const { getReview } = await import("@/lib/litchai/client");
    const review = await getReview(engineDocId);
    const [link] = await db
      .select({ requestId: serviceRequestDocument.requestId })
      .from(serviceRequestDocument)
      .where(eq(serviceRequestDocument.litchaiDocumentId, String(engineDocId)))
      .limit(1);
    const ctx = link ? await requestContext(link.requestId) : null;
    // Resume: reopen this person's newest workbench for the document, if there is one.
    const existing = await wbListByDocument(engineDocId).catch(() => ({ conversations: [] as { id: string }[] }));
    const ids = existing.conversations.map((c) => c.id);
    if (ids.length) {
      const mine = await db
        .select({ id: workbenchConversation.id, createdBy: workbenchConversation.createdBy })
        .from(workbenchConversation)
        .where(inArray(workbenchConversation.id, ids));
      const pick = ids.find((cid) => mine.some((m) => m.id === cid && m.createdBy === u.id));
      if (pick) return { ok: true, id: pick, message: "Opened where you left off." };
    }
    const clientName = ctx?.c?.company || ctx?.c?.name || "Client";
    const title = ctx ? `${ctx.req.number} · ${review.document.filename}` : review.document.filename;
    const res = await wbStart({
      client_id: review.document.client_id || null,
      document_ids: [engineDocId],
      ai_mode: ctx?.c?.aiMode === "local_only" ? "local_only" : "cloud_masked",
      client_name: clientName,
      title,
    });
    await db.insert(workbenchConversation).values({
      id: res.conversation.id,
      requestId: ctx ? ctx.req.id : null,
      clientId: ctx ? ctx.req.clientId : null,
      title,
      createdBy: u.id,
    });
    await recordAudit({ action: "workbench.opened", entity: ctx ? "request" : "workbench", entityId: ctx?.req.id ?? res.conversation.id, meta: { conversation: res.conversation.id, fromAnalysis: engineDocId } });
    return { ok: true, id: res.conversation.id };
  } catch (e) {
    return fail(e, "The workbench could not open this file.");
  }
}

// --- v7: delete, rename, remove a file, search ----------------------------------------
/** Who may delete or rename: an admin, or the person who made the workbench. */
async function owner(conversationId: string) {
  const a = await guard(conversationId);
  if (!a) return null;
  return a.role === "admin" || a.row.createdBy === a.user.id ? a : null;
}

/** Move a workbench to Trash (restorable for 30 days, then purged everywhere). */
export async function deleteWorkbenchAction(conversationId: string): Promise<Res> {
  const a = await owner(conversationId);
  if (!a) return DENIED;
  await db.update(workbenchConversation).set({ deletedAt: new Date(), deletedBy: a.user.name || a.user.email })
    .where(eq(workbenchConversation.id, conversationId));
  await recordAudit({ action: "workbench.trashed", entity: "workbench", entityId: conversationId, meta: { title: a.row.title } });
  return { ok: true, message: `"${a.row.title}" is in Trash. You can restore it for 30 days.` };
}

export async function renameWorkbenchAction(conversationId: string, title: string): Promise<Res> {
  const a = await owner(conversationId);
  if (!a) return DENIED;
  const t = title.trim().slice(0, 120);
  if (!t) return { ok: false, error: "Type a name." };
  await wbPatch(conversationId, { title: t }).catch(() => null);
  await db.update(workbenchConversation).set({ title: t, updatedAt: new Date() }).where(eq(workbenchConversation.id, conversationId));
  await recordAudit({ action: "workbench.renamed", entity: "workbench", entityId: conversationId, meta: { from: a.row.title, to: t } });
  return { ok: true, message: "Renamed." };
}

/** Take one file out of a workbench. Its upload is deleted unless a request uses it. */
export async function removeFileAction(conversationId: string, workbookId: string): Promise<Res<{ conversation: WbConversation }>> {
  const a = await owner(conversationId);
  if (!a) return DENIED;
  if (!/^[\w.-]{1,80}$/.test(workbookId)) return { ok: false, error: "That file is not in this workbench." };
  try {
    const before = await wbGet(conversationId);
    const ref = before.conversation.workbooks.find((w) => w.id === workbookId);
    if (!ref) return { ok: false, error: "That file is not in this workbench." };
    if (before.conversation.workbooks.length === 1)
      return { ok: false, error: "A workbench needs at least one file. To remove everything, move the workbench to Trash on the Analyses page." };
    const linked = typeof ref.document_id === "number" ? (await requestLinkedDocIds([ref.document_id])).has(ref.document_id) : true;
    const res = await wbRemoveFile(conversationId, workbookId, !linked);
    await touch(conversationId);
    await recordAudit({ action: "workbench.file_removed", entity: "workbench", entityId: conversationId,
      meta: { file: ref.name, upload_deleted: res.document_deleted } });
    return { ok: true, conversation: res.conversation, message: `${ref.name} was removed from this workbench.` };
  } catch (e) {
    return { ok: false, error: e instanceof WorkbenchError ? e.message : "The file could not be removed. Try again in a minute." };
  }
}

/** Search names, files and chat text. Only workbenches this person can open. */
export async function searchWorkbenchesAction(q: string): Promise<Res<{ hits: WbSearchHit[] }>> {
  const u = await getSessionUser();
  if (!u || roleOf(u) !== "admin") return DENIED;
  const words = q.trim().slice(0, 80);
  if (words.length < 2) return { ok: true, hits: [] };
  try {
    const { results } = await wbSearch(words, 60);
    const ids = results.map((r) => r.id);
    const live = ids.length
      ? await db.select({ id: workbenchConversation.id, practice: workbenchConversation.practice, createdBy: workbenchConversation.createdBy, deletedAt: workbenchConversation.deletedAt })
          .from(workbenchConversation).where(inArray(workbenchConversation.id, ids))
      : [];
    const ok = new Set(live.filter((r) => !r.deletedAt && (!r.practice || r.createdBy === u.id)).map((r) => r.id));
    return { ok: true, hits: results.filter((r) => ok.has(r.id)) };
  } catch {
    return { ok: false, error: "Search is not available now. The analysis server did not answer." };
  }
}

/** v8: open the working book (one empty sheet) for a job that started with files. */
export async function startWorkingBookAction(conversationId: string): Promise<Res<{ conversation: WbConversation }>> {
  const a = await guard(conversationId);
  if (!a) return DENIED;
  try {
    const { conversation } = await wbStartWorkingBook(conversationId);
    await touch(conversationId);
    return { ok: true, conversation };
  } catch (e) {
    return { ok: false, error: e instanceof WorkbenchError ? e.message : "The working book could not be opened. Try again in a minute." };
  }
}

